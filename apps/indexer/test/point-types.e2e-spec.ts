import { PointTokenAbi, PointTokenFactoryAbi } from '@app/contracts';
import {
  Contract,
  ContractFactory,
  JsonRpcProvider,
  Wallet,
  ZeroHash,
  getBytes,
  keccak256,
} from 'ethers';
import { readFileSync } from 'node:fs';
import { Pool } from 'pg';
import { FinalityService } from '../src/finality/finality.service';
import { ChainReader } from '../src/reader/chain-reader';
import { IndexerLease } from '../src/reader/lease';
import { ReaderService } from '../src/reader/reader.service';
import { indexerSettings } from '../src/reader/settings';

const url = process.env.TEST_POINT_INDEXER_POSTGRES_URL;
const rpc = process.env.TEST_POINT_RPC_URL;
const artifact = process.env.TEST_POINT_FACTORY_ARTIFACT;
const suite = url ? describe : describe.skip;

suite('BE-0503b point projection on Hardhat and PostgreSQL', () => {
  it('waits for canonical receipts, checks settings and rebuilds without changing retired points', async () => {
    if (!rpc || !artifact || new URL(rpc).hostname !== '127.0.0.1')
      throw new Error('Use local Hardhat and the PointTokenFactory artifact');
    const db = new Pool({ connectionString: url });
    const provider = new JsonRpcProvider(rpc, undefined, { cacheTimeout: -1 });
    let lease: IndexerLease;
    try {
      await provider.send('hardhat_metadata', []);
      if ((await db.query('SELECT 1 FROM operation LIMIT 1')).rowCount)
        throw new Error('Use a fresh migrated test database');
      const owner = Wallet.createRandom().connect(provider);
      await provider.send('hardhat_setBalance', [
        owner.address,
        '0x56BC75E2D63100000',
      ]);
      const factory = await new ContractFactory(
        PointTokenFactoryAbi,
        JSON.parse(readFileSync(artifact, 'utf8')).bytecode,
        owner,
      ).deploy();
      const anchor = await factory.deploymentTransaction().wait();
      const address = await factory.getAddress();
      const chainId = String((await provider.getNetwork()).chainId);
      const settings = indexerSettings({
        DATABASE_URL: url,
        RPC_URL: rpc,
        CHAIN_ID: chainId,
        INDEXER_CONTRACT_ADDRESS: address,
        INDEXER_START_BLOCK: String(anchor.blockNumber),
        INDEXER_START_BLOCK_HASH: anchor.blockHash,
        INDEXER_BATCH_SIZE: '25',
        INDEXER_POINT_TYPES_ENABLED: 'true',
        POINT_CHAIN_ID: chainId,
        POINT_FACTORY_ADDRESS: address,
        POINT_RPC_URL: rpc,
      });
      const chain = new ChainReader(settings);
      lease = new IndexerLease(settings);
      const reader = new ReaderService(
        chain,
        lease,
        settings,
        new FinalityService(),
      );
      await db.query("INSERT INTO signer(address,key_ref) VALUES($1,'test')", [
        owner.address.toLowerCase(),
      ]);
      await db.query(
        "INSERT INTO merchant(id,name,status,activated_at) VALUES('m','merchant','ACTIVE',now())",
      );
      async function deploy(symbol: string, revert = false) {
        const data = factory.interface.encodeFunctionData('deployPointToken', [
          symbol,
          symbol,
        ]);
        const raw = await owner.signTransaction(
          await owner.populateTransaction({
            to: address,
            data,
            gasLimit: revert ? 50000 : 8000000,
          }),
        );
        const hash = keccak256(raw);
        await db.query(
          "INSERT INTO point_type(id,merchant_id,name,name_normalized,symbol,business_model,lot_policy) VALUES($1,'m',$1,lower($1),$1,2,'FEFO_ONLY')",
          [symbol],
        );
        await db.query(
          "INSERT INTO operation(id,actor_scope,kind,subject_id,payload) VALUES($1,'merchant:m','POINT_TYPE_CREATE',$1,'{}')",
          [symbol],
        );
        await db.query(
          `INSERT INTO operation_step(id,operation_id,step_index,name,signer_address,raw_tx,tx_hash,status)
            VALUES($1,$1,1,'deployPointToken',$2,$3,$4,'SUBMITTED')`,
          [symbol, owner.address.toLowerCase(), getBytes(raw), hash],
        );
        await db.query("UPDATE operation SET status='SUBMITTED' WHERE id=$1", [
          symbol,
        ]);
        await provider.broadcastTransaction(raw).catch((error) => {
          if (!revert) throw error;
        });
        const receipt = await provider.getTransactionReceipt(hash);
        expect(receipt.status).toBe(revert ? 0 : 1);
        return receipt;
      }
      const mappings = async () =>
        (
          await db.query(
            'SELECT * FROM point_type_chain ORDER BY point_type_id',
          )
        ).rows;
      const statuses = async () =>
        (await db.query('SELECT id,status FROM point_type ORDER BY id')).rows;
      const live = await deploy('AA');
      await deploy('BB');
      await deploy('CC', true);
      await reader.pollOnce();
      expect(await mappings()).toEqual([]);
      expect((await statuses()).every((p) => p.status === 'REQUESTED')).toBe(
        true,
      );
      for (let i = 0; i < 12; i++) await provider.send('evm_mine', []);
      const receipt = await chain.receipt(
        live.hash,
        new AbortController().signal,
      );
      const lookup = jest.spyOn(chain, 'receipt');
      lookup.mockResolvedValueOnce({ ...receipt, blockHash: ZeroHash });
      await reader.pollOnce();
      expect(await mappings()).toMatchObject([
        { point_type_id: 'BB', configured_block: null },
      ]);
      for (const bad of [
        null,
        { ...receipt, logs: [] },
        {
          ...receipt,
          logs: receipt.logs.map((l) => ({
            ...l,
            address: owner.address.toLowerCase(),
          })),
        },
      ]) {
        lookup.mockResolvedValueOnce(bad);
        await reader.pollOnce();
        expect(await mappings()).toHaveLength(1);
      }
      lookup.mockRestore();
      await reader.pollOnce();
      const draft = await mappings();
      expect(draft).toMatchObject([
        { point_type_id: 'AA', configured_block: null },
        { point_type_id: 'BB', configured_block: null },
      ]);
      const snapshot = await provider.send('evm_snapshot', []);
      const orphaned = new Contract(
        draft[1].contract_address,
        PointTokenAbi,
        owner,
      );
      await (await orphaned.configureBusiness(2, ZeroHash)).wait();
      await reader.pollOnce();
      expect(await mappings()).toEqual(draft);
      await provider.send('evm_revert', [snapshot]);
      await provider.send('evm_mine', []);
      await reader.pollOnce();
      expect((await db.query('SELECT outcome FROM reorg_log')).rows).toEqual([
        { outcome: 'ROLLED_BACK' },
      ]);
      for (const [index, row] of draft.entries()) {
        const point = new Contract(row.contract_address, PointTokenAbi, owner);
        await (await point.configureBusiness(index ? 4 : 2, ZeroHash)).wait();
      }
      await reader.pollOnce();
      expect(await mappings()).toEqual(draft);
      for (let i = 0; i < 12; i++) await provider.send('evm_mine', []);
      await reader.pollOnce();
      expect(await statuses()).toEqual([
        { id: 'AA', status: 'LIVE' },
        { id: 'BB', status: 'REQUESTED' },
        { id: 'CC', status: 'FAILED' },
      ]);
      expect(
        (
          await db.query(
            "SELECT status,error_note FROM operation WHERE id='BB'",
          )
        ).rows[0],
      ).toMatchObject({
        status: 'FINALIZED',
        error_note: expect.stringContaining('business_model'),
      });
      expect(
        (await db.query("SELECT status FROM operation WHERE id='CC'")).rows[0]
          .status,
      ).toBe('CHAIN_REVERTED');
      const original = await mappings();
      await db.query(
        "UPDATE point_type SET status='RETIRED',retired_at=now() WHERE id='AA'",
      );
      const business = async () =>
        (await db.query('SELECT * FROM point_type ORDER BY id')).rows;
      const before = await business();
      await db.query(
        "DELETE FROM point_type_chain WHERE point_type_id IN ('AA','BB')",
      );
      await reader.pollOnce();
      await reader.pollOnce();
      await reader.pollOnce();
      expect(await mappings()).toEqual(original);
      expect(await business()).toEqual(before);
      expect(
        (
          await db.query(
            'SELECT id FROM chain_event WHERE finalized_at IS NOT NULL AND operation_id IS NOT NULL',
          )
        ).rowCount,
      ).toBe(4);
    } finally {
      await lease?.onApplicationShutdown();
      await db.end();
      provider.destroy();
    }
  }, 45000);
});
