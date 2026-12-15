import { INestApplicationContext } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import {
  Contract,
  ContractFactory,
  JsonRpcProvider,
  keccak256,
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
import { LocalThbChain } from '../src/thb-mint/local-thb-chain';
import {
  prepareThbMint,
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
  it('mints and credits one confirmed deposit after finality while leaving unpaid deposits untouched', async () => {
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
    let chain: LocalThbChain | undefined;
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
        THB_CONTRACT_RUNTIME_HASH: keccak256(await provider.getCode(address)),
        THB_MINT_LOCAL_PRIVATE_KEY: minter.privateKey,
      };
      await expect(LocalThbChain.connect(env)).rejects.toThrow('MINTER_ROLE');
      await (await thb.addMinter(minter.address)).wait();
      await (
        await owner.sendTransaction({ to: minter.address, value: 10n ** 18n })
      ).wait();
      chain = await LocalThbChain.connect(env);

      await postgresTransaction(pool, async (db) => {
        await db.query(
          "INSERT INTO merchant (id, name) VALUES ('mch_thb', 'THB fixture')",
        );
        await db.query(
          `INSERT INTO wallet (id, address, key_ref, owner_kind, owner_id, status, live_at)
           VALUES ('wal_thb', $1, 'fixture', 'MERCHANT', 'mch_thb', 'LIVE', now())`,
          [recipient.address.toLowerCase()],
        );
        await db.query(
          "INSERT INTO signer (address, key_ref) VALUES ($1, 'local-test-minter')",
          [minter.address.toLowerCase()],
        );
        await db.query(
          `INSERT INTO thb_deposit (id, holder_kind, holder_id, provider, provider_ref, amount_satang, amount_base, expires_at)
           VALUES ('dep_paid', 'MERCHANT', 'mch_thb', 'fixture', 'paid', 10050, $1, now() + interval '1 day'),
                  ('dep_unpaid', 'MERCHANT', 'mch_thb', 'fixture', 'unpaid', 10050, $1, now() + interval '1 day')`,
          [amount],
        );
        await db.query(
          `INSERT INTO psp_webhook (id, provider, provider_event_id, event_type, raw_body, signature, signature_ok)
           VALUES ('wh_fixture', 'fixture', 'paid', 'charge.complete', '{}'::bytea, 'fixture-valid', true)`,
        );
        await db.query(
          "UPDATE thb_deposit SET status = 'CONFIRMED', webhook_id = 'wh_fixture' WHERE id = 'dep_paid'",
        );
        for (const deposit of ['dep_paid', 'dep_unpaid']) {
          const op = 'op_' + deposit;
          await db.query(
            "INSERT INTO operation (id, actor_scope, kind, subject_id, payload) VALUES ($1, 'system:psp', 'THB_MINT', $2, '{}')",
            [op, deposit],
          );
          await db.query(
            "INSERT INTO operation_step (id, operation_id, step_index, name) VALUES ($1, $1, 1, 'mint')",
            [op],
          );
          await db.query(
            "INSERT INTO outbox (id, operation_id, topic, payload) VALUES ($1, $1, 'thb.mint.v1', '{}')",
            [op],
          );
        }
      });

      const broadcaster = new SignedStepBroadcaster(databaseUrl, chain, {
        kind: thbMintKind,
        stepName: thbMintStep,
        signerAddress: chain.signerAddress,
        logPrefix: 'thb_mint',
      });
      worker = await NestFactory.createApplicationContext(
        WorkerModule.register(
          new Map([[thbMintKind, prepareThbMint(chain)]]),
          env,
          [{ provide: SignedStepBroadcaster, useValue: broadcaster }],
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
          id: 'dep_paid',
          deposit_status: 'CONFIRMED',
          operation_status: 'SUBMITTED',
          signed: true,
          chain_event_id: null,
        },
        {
          id: 'dep_unpaid',
          deposit_status: 'PENDING_PAYMENT',
          operation_status: 'PENDING',
          signed: false,
          chain_event_id: null,
        },
      ]);
      expect((await pool.query('SELECT id FROM ledger_entry')).rows).toEqual(
        [],
      );

      const [{ depth }] = (
        await pool.query('SELECT f_finality_depth(now()) AS depth')
      ).rows;
      for (let block = 0; block < depth; block++)
        await provider.send('evm_mine', []);
      await indexer.pollOnce();
      await indexer.pollOnce();

      expect(await readStates()).toEqual([
        {
          id: 'dep_paid',
          deposit_status: 'MINTED',
          operation_status: 'FINALIZED',
          signed: true,
          chain_event_id: expect.any(String),
        },
        {
          id: 'dep_unpaid',
          deposit_status: 'PENDING_PAYMENT',
          operation_status: 'PENDING',
          signed: false,
          chain_event_id: null,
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
    } finally {
      if (worker) await worker.close();
      else chain?.close();
      await lease?.onApplicationShutdown();
      await pool.end();
      provider.destroy();
    }
  }, 45_000);
});
