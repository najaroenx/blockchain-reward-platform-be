import { KMSClient } from '@aws-sdk/client-kms';
import { Contract, ContractFactory, JsonRpcProvider, Wallet } from 'ethers';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { Pool } from 'pg';
import { KmsWalletProvisioner } from '../../api/src/merchants/infrastructure/kms-wallet-provisioner';
import { PostgresOutboxRepository } from '../src/infrastructure/postgres-outbox.repository';
import {
  EvmMerchantProvisionChain,
  MerchantProvisionChainPort,
} from '../src/merchants/merchant-provision-chain';
import { MerchantProvisionCoordinator } from '../src/merchants/merchant-provision-coordinator';
import {
  merchantProvisionKind,
  merchantProvisionTopic,
  prepareMerchantProvision,
} from '../src/merchants/prepare-merchant-provision.handler';
import { WorkerSettings } from '../src/runtime/settings';

/* eslint-disable @typescript-eslint/no-var-requires */
const { createKmsLocalServer } =
  require('../../../scripts/merchant-local/kms.cjs') as {
    createKmsLocalServer(): { server: Server };
  };
/* eslint-enable @typescript-eslint/no-var-requires */

const rpcUrl = process.env.TEST_MERCHANT_PROVISION_RPC_URL;
const databaseUrl = process.env.TEST_POSTGRES_URL;
const chainSuite = rpcUrl && databaseUrl ? describe : describe.skip;

type Step = {
  status: string;
  tx_hash: string | null;
  nonce: string | null;
  signer_address: string | null;
};

// Needs a disposable zero-gas node whose chain ID is 235, 1337 or 31337, and a migrated database.
chainSuite(
  'Merchant provisioning Worker (PostgreSQL, KMS and zero-gas chain)',
  () => {
    const savedEnvironment = { ...process.env };
    const owner = Wallet.createRandom();
    const closers: (() => Promise<unknown> | void)[] = [];
    let provider: JsonRpcProvider;
    let pool: Pool;
    let wallets: KmsWalletProvisioner;
    let outbox: PostgresOutboxRepository;
    let marketplace: Contract;
    let coupon: Contract;
    let marketplaceAddress: string;
    let environment: NodeJS.ProcessEnv;
    let chain: EvmMerchantProvisionChain;

    beforeAll(async () => {
      const kms = createKmsLocalServer().server;
      await new Promise<void>((done) => kms.listen(0, '127.0.0.1', done));
      closers.push(() => {
        kms.closeAllConnections();
        return new Promise((done) => kms.close(done));
      });
      Object.assign(process.env, {
        AWS_ENDPOINT_URL_KMS: `http://127.0.0.1:${
          (kms.address() as AddressInfo).port
        }`,
        AWS_ACCESS_KEY_ID: 'local',
        AWS_SECRET_ACCESS_KEY: 'local',
      });
      const kmsClient = new KMSClient({ region: 'ap-southeast-1' });
      wallets = new KmsWalletProvisioner(kmsClient);
      closers.push(() => kmsClient.destroy());

      pool = new Pool({ connectionString: databaseUrl });
      closers.push(() => pool.end());
      outbox = new PostgresOutboxRepository(
        new WorkerSettings(databaseUrl, 30_000),
      );
      closers.push(() => outbox.onApplicationShutdown());

      provider = new JsonRpcProvider(rpcUrl, undefined, {
        cacheTimeout: -1,
        polling: true,
      });
      provider.pollingInterval = 100;
      closers.push(() => provider.destroy());
      const deployer = owner.connect(provider);
      let nonce = 0;
      const deploy = async (name: string, args: unknown[]) => {
        const artifact = JSON.parse(
          readFileSync(
            resolve(__dirname, `../../../sandbox/contracts/${name}.json`),
            'utf8',
          ),
        );
        const deployed = await new ContractFactory(
          artifact.abi,
          artifact.bytecode,
          deployer,
        ).deploy(...args, {
          type: 0,
          gasPrice: 0,
          gasLimit: 8_000_000,
          nonce: nonce++,
        });
        return new Contract(
          await deployed.getAddress(),
          artifact.abi,
          deployer,
        );
      };
      const thb = await deploy('THB', ['Thai Baht', 'THB', 18]);
      coupon = await deploy('Coupon', ['Marketplace Coupons', 'MPC']);
      const vault = await deploy('Vault', [await thb.getAddress()]);
      marketplace = await deploy('Marketplace', [
        await thb.getAddress(),
        await coupon.getAddress(),
        await vault.getAddress(),
      ]);
      marketplaceAddress = await marketplace.getAddress();
      await eventually(
        async () => (await provider.getCode(marketplaceAddress)) !== '0x',
      );

      environment = {
        RPC_URL: rpcUrl,
        CHAIN_ID: String((await provider.getNetwork()).chainId),
        KMS_REGION: 'ap-southeast-1',
        MARKETPLACE_CONTRACT_ADDRESS: marketplaceAddress,
        COUPON_CONTRACT_ADDRESS: await coupon.getAddress(),
        MERCHANT_PROVISION_OWNER_LOCAL_PRIVATE_KEY: owner.privateKey,
      };
      chain = await EvmMerchantProvisionChain.connect(environment);
      closers.push(() => chain.close());
    }, 60_000);

    afterAll(async () => {
      for (const close of closers.reverse()) await close();
      process.env = savedEnvironment;
    });

    async function eventually(check: () => Promise<boolean>): Promise<void> {
      const deadline = Date.now() + 15_000;
      while (!(await check())) {
        if (Date.now() > deadline) throw new Error('Timed out waiting.');
        await new Promise((done) => setTimeout(done, 100));
      }
    }

    /** The same rows the API writes when it accepts POST /v1/merchants. */
    async function onboard(keyRef?: string) {
      const id = randomUUID();
      const merchantId = `mch_${id}`;
      const operationId = `op_${id}`;
      const wallet = await wallets.createWallet(id);
      await pool.query(
        "INSERT INTO merchant (id, name) VALUES ($1, 'Provision')",
        [merchantId],
      );
      await pool.query(
        `INSERT INTO wallet (id, address, key_ref, owner_kind, owner_id)
         VALUES ($1, $2, $3, 'MERCHANT', $4)`,
        [`wal_${id}`, wallet.address, keyRef ?? wallet.keyRef, merchantId],
      );
      await pool.query(
        `INSERT INTO operation (id, actor_scope, kind, subject_id, payload)
         VALUES ($1, $2, $3, $4, '{}')`,
        [
          operationId,
          `merchant:${merchantId}`,
          merchantProvisionKind,
          merchantId,
        ],
      );
      await pool.query(
        `INSERT INTO operation_step (id, operation_id, step_index, name)
         VALUES ($1 || '_s1', $1, 1, 'whitelistMerchant'),
                ($1 || '_s2', $1, 2, 'setApprovalForAll')`,
        [operationId],
      );
      await pool.query(
        "INSERT INTO outbox (id, operation_id, topic, payload) VALUES ($1, $2, $3, '{}')",
        [`obx_${id}`, operationId, merchantProvisionTopic],
      );
      return { merchantId, operationId, address: wallet.address.toLowerCase() };
    }

    async function runNextJob(): Promise<void> {
      const job = await outbox.claim([merchantProvisionKind], 'test', 30_000);
      if (!job) throw new Error('No job was claimed.');
      await outbox.execute(job, prepareMerchantProvision(chain));
    }

    async function steps(operationId: string): Promise<[Step, Step]> {
      const { rows } = await pool.query(
        `SELECT status, tx_hash, nonce::text, signer_address
           FROM operation_step WHERE operation_id = $1 ORDER BY step_index`,
        [operationId],
      );
      return [rows[0], rows[1]];
    }

    const setStep = (operationId: string, index: number, status: string) =>
      pool.query(
        'UPDATE operation_step SET status = $3 WHERE operation_id = $1 AND step_index = $2',
        [operationId, index, status],
      );

    async function operationStatus(operationId: string): Promise<string> {
      const { rows } = await pool.query(
        'SELECT status FROM operation WHERE id = $1',
        [operationId],
      );
      return rows[0].status;
    }

    /** Runs a coordinator in its own process-like scope, optionally with a faulty chain. */
    async function withCoordinator<T>(
      use: (coordinator: MerchantProvisionCoordinator) => Promise<T>,
      broadcast: MerchantProvisionChainPort['broadcast'] = (...args) =>
        chain.broadcast(...args),
    ): Promise<T> {
      const port = new Proxy<MerchantProvisionChainPort>(chain, {
        get(target, key) {
          if (key === 'broadcast') return broadcast;
          if (key === 'close') return () => undefined;
          const value = Reflect.get(target, key, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const coordinator = new MerchantProvisionCoordinator(databaseUrl, port);
      try {
        return await use(coordinator);
      } finally {
        await coordinator.onApplicationShutdown();
      }
    }
    const tick = (broadcast?: MerchantProvisionChainPort['broadcast']) =>
      withCoordinator((coordinator) => coordinator.tick(), broadcast);

    it('whitelists, waits for finality, then approves, surviving a crash at each broadcast', async () => {
      const shop = await onboard();
      await runNextJob();

      const [signed] = await steps(shop.operationId);
      expect(signed).toMatchObject({
        status: 'PENDING',
        tx_hash: expect.any(String),
        signer_address: owner.address.toLowerCase(),
      });
      expect(await provider.getTransaction(signed.tx_hash)).toBeNull();

      // The Worker dies after the node accepted the bytes but before it recorded that.
      await tick(async (...args) => {
        await chain.broadcast(...args);
        throw new Error('crash after broadcast');
      });
      expect((await steps(shop.operationId))[0].status).toBe('PENDING');
      await tick();
      const [submitted] = await steps(shop.operationId);
      expect(submitted).toEqual({ ...signed, status: 'SUBMITTED' });
      expect(await operationStatus(shop.operationId)).toBe('SUBMITTED');
      await eventually(() => marketplace.isWhitelisted(shop.address));

      for (const status of ['SUBMITTED', 'CONFIRMED']) {
        await setStep(shop.operationId, 1, status);
        expect(await tick()).toBe(false);
        expect((await steps(shop.operationId))[1].tx_hash).toBeNull();
      }

      // The Worker dies after it committed the signature but before it reached the node.
      await setStep(shop.operationId, 1, 'FINALIZED');
      await tick(async () => {
        throw new Error('crash before broadcast');
      });
      const [, approval] = await steps(shop.operationId);
      expect(approval).toEqual({
        status: 'PENDING',
        tx_hash: expect.any(String),
        nonce: '0',
        signer_address: shop.address,
      });
      expect(await provider.getTransaction(approval.tx_hash)).toBeNull();
      await tick();
      expect((await steps(shop.operationId))[1]).toEqual({
        ...approval,
        status: 'SUBMITTED',
      });
      await eventually(() =>
        coupon.isApprovedForAll(shop.address, marketplaceAddress),
      );

      expect(await provider.getBalance(shop.address)).toBe(0n);
      const { rows } = await pool.query(
        `SELECT m.status AS merchant, w.status AS wallet FROM merchant m
           JOIN wallet w ON w.owner_id = m.id WHERE m.id = $1`,
        [shop.merchantId],
      );
      expect(rows).toEqual([{ merchant: 'PENDING', wallet: 'REQUESTED' }]);
    }, 60_000);

    it('resends the same transaction after a reorg orphans either step', async () => {
      const shop = await onboard();
      await runNextJob();
      await tick();
      const orphan = async (index: number) => {
        await setStep(shop.operationId, index, 'ORPHANED');
        await pool.query(
          "UPDATE operation SET status = 'ORPHANED' WHERE id = $1",
          [shop.operationId],
        );
      };

      const [first] = await steps(shop.operationId);
      await orphan(1);
      await tick();
      expect((await steps(shop.operationId))[0]).toEqual(first);
      expect(await operationStatus(shop.operationId)).toBe('SUBMITTED');

      await setStep(shop.operationId, 1, 'FINALIZED');
      await tick();
      const [, second] = await steps(shop.operationId);
      expect(second.status).toBe('SUBMITTED');
      await orphan(2);
      await tick();
      expect((await steps(shop.operationId))[1]).toEqual(second);
      expect(await operationStatus(shop.operationId)).toBe('SUBMITTED');
    }, 60_000);

    it('keeps serving other merchants when one wallet key is unusable', async () => {
      const broken = await onboard('kms://missing-key');
      const healthy = await onboard();
      await runNextJob();
      await runNextJob();
      await withCoordinator(async (coordinator) => {
        while (await coordinator.tick());
        await setStep(broken.operationId, 1, 'FINALIZED');
        await setStep(healthy.operationId, 1, 'FINALIZED');
        while (await coordinator.tick());
      });
      expect((await steps(broken.operationId))[1]).toMatchObject({
        status: 'PENDING',
        tx_hash: null,
      });
      expect((await steps(healthy.operationId))[1].status).toBe('SUBMITTED');
    }, 60_000);

    it('gives 20 merchants consecutive owner nonces under two concurrent coordinators', async () => {
      const shops = [];
      for (let i = 0; i < 20; i++) shops.push(await onboard());
      await Promise.all(
        [0, 1].map(async () => {
          for (let i = 0; i < 10; i++) await runNextJob();
        }),
      );
      const drain = () =>
        Promise.all(
          [0, 1].map(() =>
            withCoordinator(async (coordinator) => {
              while (await coordinator.tick());
            }),
          ),
        );
      await drain();
      const ids = shops.map((shop) => shop.operationId);
      await pool.query(
        `UPDATE operation_step SET status = 'FINALIZED'
          WHERE operation_id = ANY ($1) AND step_index = 1 AND status = 'SUBMITTED'`,
        [ids],
      );
      await drain();

      const all = await Promise.all(ids.map(steps));
      const ownerNonces = all
        .map(([first]) => Number(first.nonce))
        .sort((a, b) => a - b);
      expect(ownerNonces).toEqual(
        Array.from({ length: 20 }, (_, i) => ownerNonces[0] + i),
      );
      expect(all.map(([, second]) => [second.status, second.nonce])).toEqual(
        all.map(() => ['SUBMITTED', '0']),
      );
      await eventually(async () => {
        const approved = await Promise.all(
          shops.map(({ address }) =>
            coupon.isApprovedForAll(address, marketplaceAddress),
          ),
        );
        return approved.every(Boolean);
      });
    }, 90_000);

    it('signs as a KMS platform owner and rejects a KMS key that is not the owner', async () => {
      const kmsOwner = await wallets.createWallet('owner');
      const kmsEnvironment = {
        ...environment,
        MERCHANT_PROVISION_OWNER_LOCAL_PRIVATE_KEY: undefined,
        MERCHANT_PROVISION_OWNER_KMS_KEY_ID: kmsOwner.keyRef,
      };
      await expect(
        EvmMerchantProvisionChain.connect(kmsEnvironment),
      ).rejects.toThrow('does not own the Marketplace');

      await (
        await marketplace.transferOwnership(kmsOwner.address, {
          type: 0,
          gasPrice: 0,
        })
      ).wait();
      const kmsChain = await EvmMerchantProvisionChain.connect(kmsEnvironment);
      try {
        const target = Wallet.createRandom().address.toLowerCase();
        await kmsChain.broadcast(
          await kmsChain.signWhitelist(target, 0),
          kmsChain.whitelistCall(target),
        );
        await eventually(() => marketplace.isWhitelisted(target));
      } finally {
        kmsChain.close();
      }
    }, 60_000);
  },
);
