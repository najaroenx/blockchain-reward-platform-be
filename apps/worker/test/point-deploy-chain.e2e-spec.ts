import { PointTokenFactoryAbi } from '@app/contracts';
import {
  Contract,
  ContractFactory,
  JsonRpcProvider,
  Wallet,
  keccak256,
} from 'ethers';
import { readFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { Pool } from 'pg';
import { PostgresOutboxRepository } from '../src/infrastructure/postgres-outbox.repository';
import { SignedStepBroadcaster } from '../src/infrastructure/signed-step-broadcaster';
import {
  connectPointFactory,
  pointDeployment,
  pointTypeCreateKind,
  preparePointType,
} from '../src/point-types/deploy-point-token';
import { WorkerSettings } from '../src/runtime/settings';

const rpc = process.env.TEST_POINT_RPC_URL;
const artifact = process.env.TEST_POINT_FACTORY_ARTIFACT;
const url = process.env.TEST_POSTGRES_URL;
const suite = rpc || artifact ? describe : describe.skip;

suite('BE-0503a PointTokenFactory v3 on Hardhat and PostgreSQL', () => {
  it('recovers the committed deploy before and after an RPC timeout without a second TokenDeployed', async () => {
    if (!url || !rpc || !artifact || new URL(rpc).hostname !== '127.0.0.1')
      throw new Error(
        'Use a disposable local Hardhat RPC, factory artifact and migrated test database.',
      );
    const db = new Pool({ connectionString: url });
    const provider = new JsonRpcProvider(rpc, undefined, { cacheTimeout: -1 });
    const outbox = new PostgresOutboxRepository(new WorkerSettings(url, 30000));
    let chain: Awaited<ReturnType<typeof connectPointFactory>>;
    let broadcaster: SignedStepBroadcaster;
    const step = async () =>
      (
        await db.query(
          "SELECT nonce, raw_tx, tx_hash, status FROM operation_step WHERE operation_id='op_point'",
        )
      ).rows[0];
    try {
      await provider.send('hardhat_metadata', []);
      if ((await db.query('SELECT 1 FROM operation LIMIT 1')).rowCount)
        throw new Error('Use a fresh test database.');
      const owner = Wallet.createRandom().connect(provider);
      await provider.send('hardhat_setBalance', [
        owner.address,
        '0x56BC75E2D63100000',
      ]);
      const { bytecode } = JSON.parse(readFileSync(artifact, 'utf8'));
      const deployed = await new ContractFactory(
        PointTokenFactoryAbi,
        bytecode,
        owner,
      ).deploy();
      await deployed.waitForDeployment();
      const address = await deployed.getAddress();
      const factory = new Contract(address, PointTokenFactoryAbi, provider);
      const env = {
        APP_ENV: 'test',
        POINT_RPC_URL: rpc,
        POINT_FACTORY_ADDRESS: address,
        POINT_CHAIN_ID: String((await provider.getNetwork()).chainId),
        POINT_LOCAL_PRIVATE_KEY: owner.privateKey,
      };
      await expect(
        connectPointFactory({
          ...env,
          POINT_LOCAL_PRIVATE_KEY: Wallet.createRandom().privateKey,
        }),
      ).rejects.toThrow('owner');
      await expect(
        connectPointFactory({ ...env, POINT_FACTORY_ADDRESS: owner.address }),
      ).rejects.toThrow('deployment');
      await expect(
        connectPointFactory({
          ...env,
          POINT_CHAIN_ID: env.POINT_CHAIN_ID === '1337' ? '31337' : '1337',
        }),
      ).rejects.toThrow('deployment');
      chain = await connectPointFactory(env);
      await db.query(
        "INSERT INTO signer (address,key_ref) VALUES ($1,'test')",
        [owner.address.toLowerCase()],
      );
      await db.query(`
        INSERT INTO merchant (id,name,status,activated_at) VALUES ('mch_point','Points','ACTIVE',now());
        INSERT INTO wallet (id,address,key_ref,owner_kind,owner_id,status,live_at)
          VALUES ('wal_point','0x'||repeat('a',40),'fixture','MERCHANT','mch_point','LIVE',now());
        INSERT INTO point_type (id, merchant_id, name, name_normalized, symbol)
          VALUES ('pt_test','mch_point','Loyalty','loyalty','LYT');
        INSERT INTO operation (id,actor_scope,kind,subject_id,payload)
          VALUES ('op_point','merchant:mch_point','POINT_TYPE_CREATE','pt_test',
            '{"pointTypeId":"pt_test","merchantId":"mch_point","name":"Loyalty","symbol":"LYT"}');
        INSERT INTO operation_step (id, operation_id, step_index, name)
          VALUES ('st_point','op_point',1,'deployPointToken');
        INSERT INTO outbox (id,operation_id,topic,payload)
          SELECT 'obx_point',id,'point-type.create.v1',payload FROM operation WHERE id='op_point';`);
      const claim = () => outbox.claim([pointTypeCreateKind], 'test', 30000);
      const job = await claim();
      await outbox.execute(job, async (tx, claimed) => {
        await preparePointType(chain)(tx, claimed);
        broadcaster = new SignedStepBroadcaster(
          url,
          chain,
          pointDeployment(chain.ownerAddress),
        );
        broadcaster.onApplicationBootstrap();
        await broadcaster.beforeApplicationShutdown();
        await broadcaster.onApplicationShutdown();
        broadcaster = undefined;
        expect(await step()).toMatchObject({
          raw_tx: null,
          nonce: null,
          status: 'PENDING',
        });
        expect(await factory.getDeployedTokensCount()).toBe(0n);
      });
      const signed = await step();
      expect(signed).toMatchObject({
        status: 'PENDING',
        nonce: '1',
        tx_hash: keccak256(signed.raw_tx),
      });
      await db.query(`INSERT INTO outbox (id,operation_id,topic,payload)
          SELECT 'obx_duplicate',operation_id,topic,payload FROM outbox WHERE id='obx_point'`);
      expect(await claim()).toBeUndefined();

      chain = await connectPointFactory(env);
      let accepted = false;
      broadcaster = new SignedStepBroadcaster(
        url,
        {
          close: () => chain.close(),
          broadcast: async (raw, hash) => {
            await chain.broadcast(raw, hash);
            accepted = true;
            throw new Error('Simulated failure after RPC submission');
          },
        },
        pointDeployment(chain.ownerAddress),
      );
      broadcaster.onApplicationBootstrap();
      for (let n = 0; n < 100 && !accepted; n++) await wait(30);
      expect(accepted).toBe(true);
      await broadcaster.beforeApplicationShutdown();
      await broadcaster.onApplicationShutdown();
      broadcaster = undefined;
      expect(await step()).toEqual(signed);

      chain = await connectPointFactory(env);
      broadcaster = new SignedStepBroadcaster(
        url,
        chain,
        pointDeployment(chain.ownerAddress),
      );
      broadcaster.onApplicationBootstrap();
      for (let n = 0; n < 100 && (await step()).status !== 'SUBMITTED'; n++)
        await wait(30);
      expect(await step()).toEqual({ ...signed, status: 'SUBMITTED' });
      expect(await factory.getDeployedTokensCount()).toBe(1n);
      const logs = await factory.queryFilter(factory.filters.TokenDeployed());
      expect(logs).toHaveLength(1);
      expect(logs[0].transactionHash).toBe(signed.tx_hash);
      expect([...factory.interface.parseLog(logs[0]).args]).toEqual([
        await factory.deployedTokens(0),
        'Loyalty',
        'LYT',
        owner.address,
      ]);
      expect(
        (await db.query("SELECT status FROM point_type WHERE id='pt_test'"))
          .rows,
      ).toEqual([{ status: 'REQUESTED' }]);
      expect((await db.query('SELECT * FROM point_type_chain')).rowCount).toBe(
        0,
      );
      console.info({
        chainId: env.POINT_CHAIN_ID,
        factory: address,
        txHash: signed.tx_hash,
      });
    } finally {
      await broadcaster?.beforeApplicationShutdown();
      await broadcaster?.onApplicationShutdown();
      if (!broadcaster) chain?.close();
      await outbox.onApplicationShutdown();
      await db.end();
      provider.destroy();
    }
  }, 30000);
});
