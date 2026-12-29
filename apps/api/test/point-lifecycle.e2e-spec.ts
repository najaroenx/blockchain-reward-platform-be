import { PointConfigurationWorker } from '../../worker/src/point-types/point-configuration.worker';
import { PointTokenFactoryAbi } from '@app/contracts';
import { Test, TestingModule } from '@nestjs/testing';
import { ContractFactory, JsonRpcProvider, Wallet } from 'ethers';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import * as request from 'supertest';
import { DataSource } from 'typeorm';
import { ReaderModule } from '../../indexer/src/reader/reader.module';
import { ReaderService } from '../../indexer/src/reader/reader.service';
import { PostgresOutboxRepository } from '../../worker/src/infrastructure/postgres-outbox.repository';
import { SignedStepBroadcaster } from '../../worker/src/infrastructure/signed-step-broadcaster';
import {
  connectPointFactory,
  pointDeployment,
  pointTypeCreateKind,
  preparePointType,
} from '../../worker/src/point-types/deploy-point-token';
import { WorkerSettings } from '../../worker/src/runtime/settings';
import { AppModule } from '../src/app.module';
import { Argon2PasswordHasher } from '../src/auth/infrastructure/hashing/argon2-password-hasher';

const rpc = process.env.TEST_POINT_RPC_URL;
const artifact = process.env.TEST_POINT_FACTORY_ARTIFACT;
const suite = rpc || artifact ? describe : describe.skip;

suite(
  'FEAT-04 merchant lifecycle on a fresh local database and Hardhat',
  () => {
    it('separates final deployment from confirmed owner configuration', async () => {
      const url = process.env.DATABASE_URL;
      if (
        !url ||
        url !== process.env.TEST_POSTGRES_URL ||
        !rpc ||
        !artifact ||
        new URL(rpc).hostname !== '127.0.0.1' ||
        new URL(url).hostname !== '127.0.0.1' ||
        process.env.POINT_TYPE_ADMISSION_ENABLED !== 'true'
      )
        throw new Error(
          'Use an empty local test database, local Hardhat and enabled admission.',
        );
      const app = (
        await Test.createTestingModule({ imports: [AppModule] }).compile()
      ).createNestApplication();
      const provider = new JsonRpcProvider(rpc, undefined, {
        cacheTimeout: -1,
      });
      const outbox = new PostgresOutboxRepository(
        new WorkerSettings(url, 30000),
      );
      let broadcaster: SignedStepBroadcaster;
      let configuration: PointConfigurationWorker;
      let indexer: TestingModule;
      try {
        await app.init();
        const db = app.get(DataSource);
        expect(await db.query('SELECT id FROM merchant LIMIT 1')).toEqual([]);
        expect(await db.query('SELECT id FROM operation LIMIT 1')).toEqual([]);
        await provider.send('hardhat_metadata', []);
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
        const env = {
          APP_ENV: 'test',
          DATABASE_URL: url,
          RPC_URL: rpc,
          POINT_RPC_URL: rpc,
          CHAIN_ID: String((await provider.getNetwork()).chainId),
          POINT_CHAIN_ID: String((await provider.getNetwork()).chainId),
          POINT_FACTORY_ADDRESS: address,
          INDEXER_CONTRACT_ADDRESS: address,
          INDEXER_POINT_TYPES_ENABLED: 'true',
          INDEXER_START_BLOCK: String(anchor.blockNumber),
          INDEXER_START_BLOCK_HASH: anchor.blockHash,
          INDEXER_BATCH_SIZE: '25',
        };
        indexer = await Test.createTestingModule({
          imports: [ReaderModule.configure(env)],
        }).compile();
        const reader = indexer.get(ReaderService);
        const password = 'correct-horse-battery-staple';
        const email = 'point-journey@shop.co.th';
        await db.query(
          "INSERT INTO signer(address,key_ref) VALUES ($1,'test')",
          [owner.address.toLowerCase()],
        );
        await db.query(`INSERT INTO merchant(id,name,status,activated_at) VALUES ('mch_journey','Merchant','ACTIVE',now());
        INSERT INTO wallet(id,address,key_ref,owner_kind,owner_id,status,live_at)
        VALUES ('wal_journey','0x'||repeat('a',40),'test','MERCHANT','mch_journey','LIVE',now())`);
        await db.query(
          `INSERT INTO merchant_admin(id,merchant_id,email,email_normalized,password_hash,display_name)
        VALUES ('adm_journey','mch_journey',$1,$1,$2,'Admin')`,
          [email, await new Argon2PasswordHasher().hash(password)],
        );
        const http = request(app.getHttpServer());
        const login = await http
          .post('/api/v1/auth/login')
          .send({ email, password })
          .expect(200);
        const auth = 'Bearer ' + login.body.accessToken;
        const path = '/api/v1/point-types';
        const created = await http
          .post(path)
          .set('Authorization', auth)
          .set('Idempotency-Key', randomUUID())
          .send({
            name: 'Journey',
            symbol: 'JNY',
            decimals: 18,
            business: { model: 2, lotPolicy: 'FEFO_ONLY' },
          })
          .expect(202);
        const detail = async () =>
          (
            await http
              .get(path + '/' + created.body.pointTypeId)
              .set('Authorization', auth)
              .expect(200)
          ).body;
        const workerEnv = { ...env, POINT_LOCAL_PRIVATE_KEY: owner.privateKey };
        const chain = await connectPointFactory(workerEnv);
        configuration = new PointConfigurationWorker(url, workerEnv);
        broadcaster = new SignedStepBroadcaster(
          url,
          chain,
          pointDeployment(chain.ownerAddress),
        );
        const job = await outbox.claim([pointTypeCreateKind], 'journey', 30000);
        await outbox.execute(job, preparePointType(chain));
        broadcaster.onApplicationBootstrap();
        const operation = async () =>
          (
            await http
              .get(created.headers.location)
              .set('Authorization', auth)
              .expect(200)
          ).body;
        for (
          let attempt = 0;
          attempt < 100 && (await operation()).status !== 'SUBMITTED';
          attempt++
        )
          await wait(40);
        expect((await operation()).status).toBe('SUBMITTED');
        await reader.pollOnce();
        expect(await detail()).toMatchObject({
          status: 'REQUESTED',
          contractAddress: null,
          readyToIssue: false,
        });
        expect(await configuration.runOnce()).toBe(false);
        const finalize = async () => {
          for (let i = 0; i < 12; i++) await provider.send('evm_mine', []);
          await reader.pollOnce();
        };
        await finalize();
        expect(await operation()).toMatchObject({
          operationId: created.body.operationId,
          status: 'SUBMITTED',
          terminal: false,
          steps: [
            { index: 1, name: 'deployPointToken', status: 'FINALIZED' },
            {
              index: 2,
              name: 'configureBusiness',
              status: 'PENDING',
              txHash: null,
            },
          ],
        });
        const draft = await detail();
        expect(draft).toMatchObject({
          status: 'REQUESTED',
          configurationStatus: 'PENDING',
          readyToIssue: false,
        });
        expect(await configuration.runOnce()).toBe(true);
        expect(await configuration.runOnce()).toBe(false);
        const submitted = await operation();
        expect(submitted.steps[1]).toMatchObject({
          status: 'SUBMITTED',
          txHash: expect.stringMatching(/^0x[0-9a-f]{64}$/),
        });
        expect(submitted.steps[0].txHash).not.toEqual(
          submitted.steps[1].txHash,
        );
        await reader.pollOnce();
        expect(await detail()).toEqual(draft);
        expect((await operation()).terminal).toBe(false);
        await finalize();
        expect(await operation()).toMatchObject({
          operationId: created.body.operationId,
          status: 'FINALIZED',
          terminal: true,
          steps: submitted.steps.map((step) => ({
            ...step,
            status: 'FINALIZED',
          })),
        });
        expect(await configuration.runOnce()).toBe(false);
        expect(await detail()).toMatchObject({
          status: 'LIVE',
          configurationStatus: 'VERIFIED',
          readyToIssue: true,
        });
        const id = created.body.pointTypeId;
        const retired = await http
          .post(path + '/' + id + '/retire')
          .set('Authorization', auth)
          .expect(200);
        const before = await detail();
        expect(before).toMatchObject({
          status: 'RETIRED',
          retiredAt: retired.body.retiredAt,
          readyToIssue: false,
        });
        await db.query('DELETE FROM point_type_chain WHERE point_type_id=$1', [
          id,
        ]);
        await reader.pollOnce();
        await reader.pollOnce();
        expect(await detail()).toEqual(before);
      } finally {
        await configuration?.beforeApplicationShutdown();
        await configuration?.onApplicationShutdown();
        await broadcaster?.beforeApplicationShutdown();
        await broadcaster?.onApplicationShutdown();
        await outbox.onApplicationShutdown();
        await indexer?.close();
        await app.close();
        provider.destroy();
      }
    }, 30000);
  },
);
