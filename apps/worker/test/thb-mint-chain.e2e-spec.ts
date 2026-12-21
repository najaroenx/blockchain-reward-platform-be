import { INestApplication, INestApplicationContext } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import {
  Contract,
  ContractFactory,
  getBytes,
  keccak256,
  Transaction,
  JsonRpcProvider,
  Wallet,
} from 'ethers';
import { readFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { Pool } from 'pg';
import { FinalityService } from '../../indexer/src/finality/finality.service';
import { ChainReader } from '../../indexer/src/reader/chain-reader';
import { IndexerLease } from '../../indexer/src/reader/lease';
import { ReaderService } from '../../indexer/src/reader/reader.service';
import { indexerSettings } from '../../indexer/src/reader/settings';
import { postgresTransaction } from '../src/infrastructure/postgres-transaction';
import { SignedStepBroadcaster } from '../src/infrastructure/signed-step-broadcaster';
import { connectThbChain } from '../src/thb-mint/thb-chain';
import { DepositReconciler } from '../src/thb-mint/deposit-reconciler';
import { AppModule } from '../../api/src/app.module';
import { Argon2PasswordHasher } from '../../api/src/auth/infrastructure/hashing/argon2-password-hasher';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import {
  prepareThbMint,
  verifySignedMint,
  thbMintKind,
  thbMintStep,
} from '../src/thb-mint/prepare-thb-mint';
import { WorkerModule } from '../src/worker.module';

const rpcUrl = process.env.TEST_THB_RPC_URL;
const artifactPath = process.env.TEST_THB_ARTIFACT;
const databaseUrl = process.env.TEST_POSTGRES_URL;
const localSuite = rpcUrl || artifactPath ? describe : describe.skip;
const amount = '100500000000000000000';

localSuite('THB mint on local Hardhat and PostgreSQL', () => {
  it('recovers a manual mint across restart, timeout and reorg and never credits a revert', async () => {
    if (!rpcUrl || !artifactPath || !databaseUrl)
      throw new Error('Configure the local THB test inputs.');
    const url = new URL(rpcUrl);
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1') {
      throw new Error('Use a disposable Hardhat node on IPv4 loopback.');
    }

    const provider = new JsonRpcProvider(rpcUrl, undefined, {
      cacheTimeout: -1,
    });
    const pool = new Pool({ connectionString: databaseUrl });
    let worker: INestApplicationContext | undefined;
    let lease: IndexerLease | undefined;
    let chain: Awaited<ReturnType<typeof connectThbChain>> | undefined;
    let api: INestApplication | undefined;
    try {
      await provider.send('hardhat_metadata', []);
      const [{ fresh }] = (
        await pool.query(
          'SELECT NOT EXISTS (SELECT 1 FROM indexer_cursor) AND NOT EXISTS (SELECT 1 FROM operation) AS fresh',
        )
      ).rows;
      if (!fresh)
        throw new Error('Use a fresh migrated PostgreSQL test database.');

      const owner = await provider.getSigner(0);
      const recipient = await provider.getSigner(2);
      const minter = Wallet.createRandom();
      const artifact = JSON.parse(readFileSync(artifactPath, 'utf8'));
      const deployed = await new ContractFactory(
        artifact.abi,
        artifact.bytecode,
        owner,
      ).deploy('Local THB', 'THB', 18);
      const anchor = await deployed.deploymentTransaction().wait();
      const address = await deployed.getAddress();
      const thb = new Contract(address, artifact.abi, owner);
      const chainId = String((await provider.getNetwork()).chainId);
      const env = {
        APP_ENV: 'test',
        DATABASE_URL: databaseUrl,
        RPC_URL: rpcUrl,
        CHAIN_ID: chainId,
        THB_CONTRACT_ADDRESS: address,
        THB_MINT_LOCAL_PRIVATE_KEY: minter.privateKey,
      };
      await expect(connectThbChain(env)).rejects.toThrow('owner');
      await (await thb.transferOwnership(minter.address)).wait();
      await (
        await owner.sendTransaction({ to: minter.address, value: 10n ** 18n })
      ).wait();
      chain = await connectThbChain(env);

      await postgresTransaction(pool, async (db) => {
        await db.query(
          "INSERT INTO merchant (id, name,status,activated_at) VALUES ('mch_thb', 'THB fixture','ACTIVE',now())",
        );
        await db.query(
          "INSERT INTO signer (address, key_ref) VALUES ($1, 'local-test-minter')",
          [minter.address.toLowerCase()],
        );
      });
      const password = randomUUID();
      await pool.query(
        "INSERT INTO platform_admin(id,username,password_hash) VALUES ('plat_thb','thb-test',$1)",
        [await new Argon2PasswordHasher().hash(password)],
      );
      if (process.env.DATABASE_URL !== databaseUrl)
        throw new Error('Use the same disposable API database');
      api = await NestFactory.create(AppModule, {
        logger: false,
        abortOnError: false,
      });
      await api.listen(0, '127.0.0.1');
      const http = request(api.getHttpServer());
      const login = await http
        .post('/api/v1/auth/platform/login')
        .send({ username: 'thb-test', password })
        .expect(200);
      const submit = (key: string) =>
        http
          .post('/v1/deposits')
          .set('Authorization', 'Bearer ' + login.body.accessToken)
          .set('Idempotency-Key', key)
          .send({ merchantId: 'mch_thb', amountSatang: '10050' });
      const key = randomUUID();
      const {
        body: { depositId },
      } = await submit(key).expect(201);
      expect((await submit(key).expect(200)).body.depositId).toBe(depositId);
      const snapshot = await provider.send('evm_snapshot', []);
      worker = await NestFactory.createApplicationContext(
        WorkerModule.register(
          new Map([[thbMintKind, prepareThbMint(chain)]]),
          env,
          [DepositReconciler],
        ),
        { logger: false },
      );
      const signed = async () =>
        (
          await pool.query(
            'SELECT raw_tx,tx_hash FROM operation_step WHERE raw_tx IS NOT NULL',
          )
        ).rows[0];
      const readyBy = Date.now() + 6000;
      while (
        !(
          await pool.query("SELECT 1 FROM worker_attempt WHERE outcome='RETRY'")
        ).rowCount &&
        Date.now() < readyBy
      )
        await wait(100);
      expect(
        (await pool.query("SELECT 1 FROM worker_attempt WHERE outcome='RETRY'"))
          .rowCount,
      ).toBeGreaterThan(0);
      expect(await signed()).toBeUndefined();
      await pool.query(
        `INSERT INTO wallet (id, address, key_ref, owner_kind, owner_id, status, live_at)
           VALUES ('wal_thb', $1, 'fixture', 'MERCHANT', 'mch_thb', 'LIVE', now())`,
        [recipient.address.toLowerCase()],
      );

      const until = Date.now() + 8000;
      while (!(await signed()) && Date.now() < until) await wait(100);
      await worker.close();
      worker = undefined;
      const step = await signed();
      expect(step).toBeDefined();
      expect(await thb.totalSupply()).toBe(0n);
      // Simulate a lost RPC response after acceptance, before SUBMITTED committed.
      const send = jest
        .spyOn(JsonRpcProvider.prototype, 'broadcastTransaction')
        .mockImplementationOnce(async (raw) => {
          await provider.broadcastTransaction(raw);
          throw new Error('RPC timeout after acceptance');
        });
      try {
        await chain.broadcast(step.raw_tx, step.tx_hash);
      } finally {
        send.mockRestore();
      }
      const broadcaster = new SignedStepBroadcaster(databaseUrl, chain, {
        kind: thbMintKind,
        stepName: thbMintStep,
        signerAddress: chain.ownerAddress,
        logPrefix: 'thb_mint',
        verify: verifySignedMint,
        recoverOrphaned: true,
      });
      worker = await NestFactory.createApplicationContext(
        WorkerModule.register(
          new Map([[thbMintKind, prepareThbMint(chain)]]),
          env,
          [
            DepositReconciler,
            { provide: SignedStepBroadcaster, useValue: broadcaster },
          ],
        ),
        { logger: false },
      );

      const readStates = async () =>
        (
          await pool.query(
            `SELECT d.id, d.status AS deposit_status, o.status AS operation_status,
                s.raw_tx IS NOT NULL AS signed, m.chain_event_id
           FROM thb_deposit d JOIN operation o ON o.subject_id = d.id
           JOIN operation_step s ON s.operation_id = o.id
           LEFT JOIN thb_mint m ON m.deposit_id = d.id ORDER BY d.id`,
          )
        ).rows;
      const deadline = Date.now() + 10_000;
      while (
        (await readStates())[0].operation_status !== 'SUBMITTED' &&
        Date.now() < deadline
      ) {
        await wait(100);
      }

      const settings = indexerSettings({
        ...env,
        INDEXER_CONTRACT_ABI: 'THB',
        INDEXER_THB_MINT_ENABLED: 'true',
        INDEXER_CONTRACT_ADDRESS: address,
        INDEXER_START_BLOCK: String(anchor.blockNumber),
        INDEXER_START_BLOCK_HASH: anchor.blockHash,
        INDEXER_BATCH_SIZE: '25',
      });
      lease = new IndexerLease(settings);
      const indexer = new ReaderService(
        new ChainReader(settings),
        lease,
        settings,
        new FinalityService(),
      );
      await indexer.pollOnce();
      expect(await thb.balanceOf(recipient.address)).toBe(BigInt(amount));
      expect(await readStates()).toEqual([
        {
          id: depositId,
          deposit_status: 'CONFIRMED',
          operation_status: 'SUBMITTED',
          signed: true,
          chain_event_id: null,
        },
      ]);
      expect((await pool.query('SELECT id FROM ledger_entry')).rows).toEqual(
        [],
      );

      await provider.send('evm_revert', [snapshot]);
      await provider.send('evm_mine', []);
      await indexer.pollOnce();
      expect((await pool.query('SELECT * FROM ledger_entry')).rows).toEqual([]);
      const recoveredBy = Date.now() + 5000;
      while (
        !(await provider.getTransactionReceipt(step.tx_hash)) &&
        Date.now() < recoveredBy
      )
        await wait(100);
      expect(await provider.getTransactionReceipt(step.tx_hash)).not.toBeNull();
      const [{ depth }] = (
        await pool.query('SELECT f_finality_depth(now()) AS depth')
      ).rows;
      for (let block = 0; block < depth; block++)
        await provider.send('evm_mine', []);
      await indexer.pollOnce();
      await indexer.pollOnce();

      expect(await readStates()).toEqual([
        {
          id: depositId,
          deposit_status: 'MINTED',
          operation_status: 'FINALIZED',
          signed: true,
          chain_event_id: expect.any(String),
        },
      ]);
      const ledger = (
        await pool.query(
          'SELECT account, account_id, amount FROM ledger_entry ORDER BY entry_seq',
        )
      ).rows;
      expect(ledger).toEqual([
        { account: 'MERCHANT_THB', account_id: 'MERCHANT_THB:mch_thb', amount },
        {
          account: 'ISSUANCE',
          account_id: 'ISSUANCE:thb',
          amount: '-' + amount,
        },
      ]);
      expect(
        (
          await pool.query(
            'SELECT account, account_id, amount FROM thb_balance ORDER BY account DESC',
          )
        ).rows,
      ).toEqual(ledger);
      expect(await thb.totalSupply()).toBe(BigInt(amount));
      const receipt = await provider.getTransactionReceipt(step.tx_hash);
      const read = await http
        .get('/v1/deposits/' + depositId)
        .set('Authorization', 'Bearer ' + login.body.accessToken)
        .expect(200);
      expect(read.body.mint).toMatchObject({
        txHash: step.tx_hash,
        mintedBlock: receipt.blockNumber,
        amountBase: amount,
      });
      // Keep the calldata valid but force a real out-of-gas receipt on the second deposit.
      const sign = chain.sign.bind(chain);
      const lowGas = jest
        .spyOn(chain, 'sign')
        .mockImplementationOnce(async (args, nonce, keyRef) => {
          const signed = await sign(args, nonce, keyRef);
          const tx = Transaction.from(
            '0x' + Buffer.from(signed.raw).toString('hex'),
          );
          tx.gasLimit = 30000n;
          tx.signature = minter.signingKey.sign(tx.unsignedHash);
          return {
            raw: getBytes(tx.serialized),
            hash: keccak256(tx.serialized),
          };
        });
      const second = (await submit(randomUUID()).expect(201)).body.depositId;
      const state = async () =>
        (await readStates()).find((row) => row.id === second);
      const timeout = Date.now() + 10000;
      while (
        (await state())?.operation_status !== 'SUBMITTED' &&
        Date.now() < timeout
      )
        await wait(100);
      expect((await state())?.operation_status).toBe('SUBMITTED');
      lowGas.mockRestore();
      await indexer.pollOnce();
      expect((await state()).operation_status).toBe('SUBMITTED');
      for (let n = 0; n < depth; n++) await provider.send('evm_mine', []);
      await indexer.pollOnce();
      expect(await state()).toMatchObject({
        operation_status: 'CHAIN_REVERTED',
        deposit_status: 'CONFIRMED',
        chain_event_id: null,
      });
      expect((await pool.query('SELECT * FROM ledger_entry')).rowCount).toBe(2);
      expect(await thb.totalSupply()).toBe(BigInt(amount));
    } finally {
      await api?.close();
      if (worker) await worker.close();
      else chain?.close();
      await lease?.onApplicationShutdown();
      await pool.end();
      provider.destroy();
    }
  }, 45_000);
});
