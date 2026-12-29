import { Contract, ContractFactory, JsonRpcProvider, Wallet } from 'ethers';
import { ChildProcess, spawn } from 'node:child_process';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import { AddressInfo, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { Client } from 'pg';

/* eslint-disable @typescript-eslint/no-var-requires */
const { createKmsLocalServer } =
  require('../../../scripts/merchant-local/kms.cjs') as {
    createKmsLocalServer(): {
      server: Server;
      keys: Map<string, { privateKeyHex: string }>;
    };
  };
/* eslint-enable @typescript-eslint/no-var-requires */

// Needs `npm run build:all`, a disposable zero-gas node on chain 235, 1337 or 31337,
// and a freshly migrated PostgreSQL 17 database that no other suite has used.
const rpcUrl = process.env.TEST_MERCHANT_PROVISION_RPC_URL;
const databaseUrl = process.env.TEST_POSTGRES_URL;
const fullSuite = rpcUrl && databaseUrl ? describe : describe.skip;

const root = resolve(__dirname, '../../..');
const region = 'ap-southeast-1';
const password = 'full-journey-password-123';
const finalityDepth = 2;

type Role = 'api' | 'worker' | 'indexer';
interface Reply {
  status: number;
  headers: Headers;
  body: any;
}

fullSuite('Merchant onboarding from sign-up to ACTIVE', () => {
  const owner = Wallet.createRandom();
  const running = new Map<Role, ChildProcess>();
  const secrets = new Set<string>([
    password,
    owner.privateKey,
    owner.privateKey.slice(2),
  ]);
  const kms = createKmsLocalServer();
  let logs = '';
  let workingDirectory: string;
  let baseUrl: string;
  let db: Client;
  let provider: JsonRpcProvider;
  let marketplace: Contract;
  let coupon: Contract;
  let environments: Record<Role, Record<string, string>>;

  /** Runs the built app as its own process, with only the environment given here. */
  function start(role: Role) {
    const main = join(root, 'dist/apps', role, 'main.js');
    if (!existsSync(main)) throw new Error('Run `npm run build:all` first.');
    const child = spawn(process.execPath, [main], {
      cwd: workingDirectory, // Keeps dotenv away from a developer's .env.
      env: { PATH: process.env.PATH, ...environments[role] },
    });
    for (const stream of [child.stdout, child.stderr])
      stream.on('data', (chunk) => (logs += chunk));
    running.set(role, child);
  }

  async function stop(role: Role) {
    const child = running.get(role);
    running.delete(role);
    if (!child || child.exitCode !== null) return;
    const exited = new Promise((done) => child.once('exit', done));
    child.kill('SIGTERM');
    await exited;
  }

  async function eventually<T>(
    read: () => Promise<T>,
    accept: (value: T) => boolean,
    timeoutMs = 30_000,
  ): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const value = await read();
      if (accept(value)) return value;
      if (Date.now() > deadline)
        throw new Error(
          `Timed out at ${JSON.stringify(value)}\n${logs.slice(-3_000)}`,
        );
      await wait(50);
    }
  }

  async function call(
    method: 'GET' | 'POST',
    path: string,
    options: { token?: string; body?: unknown; cookie?: string } = {},
  ): Promise<Reply> {
    const response = await fetch(baseUrl + path, {
      method,
      headers: {
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
        ...(options.cookie ? { Cookie: options.cookie } : {}),
        ...(method === 'POST' ? { 'Idempotency-Key': randomUUID() } : {}),
      },
      body: options.body ? JSON.stringify(options.body) : undefined,
    });
    const text = await response.text();
    return {
      status: response.status,
      headers: response.headers,
      body: text ? JSON.parse(text) : undefined,
    };
  }

  function rememberTokens({ headers, body }: Reply) {
    const cookie = headers
      .getSetCookie()
      .find((value) => value.startsWith('refresh_token='))
      .split(';')[0];
    secrets.add(body.accessToken);
    secrets.add(cookie.slice('refresh_token='.length));
    return { token: body.accessToken as string, cookie };
  }

  async function signUp() {
    const email = `full-${randomUUID()}@example.test`;
    const registered = await call('POST', '/api/v1/auth/register', {
      body: { email, password, displayName: 'Full Journey' },
    });
    expect(registered.status).toBe(201);
    const login = await call('POST', '/api/v1/auth/login', {
      body: { email, password },
    });
    expect(login.status).toBe(200);
    expect(login.body.merchantId ?? null).toBeNull();
    return rememberTokens(login);
  }

  const createMerchant = (token: string) =>
    call('POST', '/v1/merchants', { token, body: { name: 'ร้านครบวงจร' } });

  function createCouponType(token: string) {
    const thai = (offsetMs: number) =>
      new Date(Date.now() + offsetMs + 7 * 3_600_000)
        .toISOString()
        .slice(0, 19) + '+07:00';
    return call('POST', '/v1/coupon-types', {
      token,
      body: {
        name: `Full journey ${randomUUID()}`,
        faceValue: '100000000000000000000',
        totalSupply: 10,
        startsAt: thai(300_000),
        expiresAt: thai(86_400_000),
      },
    });
  }

  async function deployContracts() {
    const deployer = owner.connect(provider);
    let nonce = 0;
    const deploy = async (name: string, args: unknown[]) => {
      const { abi, bytecode } = JSON.parse(
        readFileSync(join(root, 'sandbox/contracts', `${name}.json`), 'utf8'),
      );
      const contract = await new ContractFactory(
        abi,
        bytecode,
        deployer,
      ).deploy(...args, {
        type: 0,
        gasPrice: 0,
        gasLimit: 8_000_000,
        nonce: nonce++,
      });
      return new Contract(await contract.getAddress(), abi, deployer);
    };
    const thb = await deploy('THB', ['Thai Baht', 'THB', 18]);
    coupon = await deploy('Coupon', ['Marketplace Coupons', 'MPC']);
    const vault = await deploy('Vault', [await thb.getAddress()]);
    marketplace = await deploy('Marketplace', [
      await thb.getAddress(),
      await coupon.getAddress(),
      await vault.getAddress(),
    ]);
    const address = await marketplace.getAddress();
    await eventually(
      () => provider.getCode(address),
      (code) => code !== '0x',
    );
  }

  beforeAll(async () => {
    workingDirectory = mkdtempSync(join(tmpdir(), 'merchant-full-'));
    await new Promise<void>((done) => kms.server.listen(0, '127.0.0.1', done));
    db = new Client({ connectionString: databaseUrl });
    await db.connect();
    await db.query(
      `INSERT INTO finality_config (id, depth_blocks, effective_from)
       VALUES ('fin_full_journey', $1, now())`,
      [finalityDepth],
    );
    provider = new JsonRpcProvider(rpcUrl, undefined, { cacheTimeout: -1 });
    await deployContracts();

    const port = await new Promise<number>((done) => {
      const probe = createServer().listen(0, '127.0.0.1', () => {
        const free = (probe.address() as AddressInfo).port;
        probe.close(() => done(free));
      });
    });
    baseUrl = `http://127.0.0.1:${port}`;
    const anchor = await provider.getBlock('latest');
    const signingKey = generateKeyPairSync('ec', {
      namedCurve: 'P-256',
    }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
    secrets.add(signingKey.split('\n')[1]);
    const common = {
      APP_ENV: 'test',
      LOG_LEVEL: 'trace',
      DATABASE_URL: databaseUrl,
    };
    const kmsAccess = {
      AWS_ENDPOINT_URL_KMS: `http://127.0.0.1:${
        (kms.server.address() as AddressInfo).port
      }`,
      AWS_ACCESS_KEY_ID: 'local-only',
      AWS_SECRET_ACCESS_KEY: 'local-only',
      AWS_EC2_METADATA_DISABLED: 'true',
    };
    const contracts = {
      RPC_URL: rpcUrl,
      CHAIN_ID: String((await provider.getNetwork()).chainId),
      MARKETPLACE_CONTRACT_ADDRESS: await marketplace.getAddress(),
      COUPON_CONTRACT_ADDRESS: await coupon.getAddress(),
    };
    environments = {
      api: {
        ...common,
        ...kmsAccess,
        HOST: '127.0.0.1',
        PORT: String(port),
        AUTH_SIGNING_PRIVATE_KEY_PEM: signingKey,
        MERCHANT_WALLET_KMS_REGION: region,
      },
      worker: {
        ...common,
        ...kmsAccess,
        ...contracts,
        KMS_REGION: region,
        MERCHANT_PROVISION_ENABLED: 'true',
        MERCHANT_PROVISION_OWNER_LOCAL_PRIVATE_KEY: owner.privateKey,
      },
      indexer: {
        ...common,
        ...contracts,
        PORT: '0',
        INDEXER_CONTRACT_ADDRESS: contracts.COUPON_CONTRACT_ADDRESS,
        INDEXER_CONTRACT_ABI: 'Coupon',
        INDEXER_START_BLOCK: String(anchor.number),
        INDEXER_START_BLOCK_HASH: anchor.hash,
        INDEXER_POLL_MS: '100',
      },
    };
    start('api');
    start('indexer');
    await eventually(
      () =>
        fetch(`${baseUrl}/readyz`).then(
          ({ ok }) => ok,
          () => false,
        ),
      Boolean,
    );
  }, 60_000);

  afterAll(async () => {
    for (const role of [...running.keys()]) await stop(role);
    provider?.destroy();
    await db?.end();
    kms.server.closeAllConnections();
    await new Promise((done) => kms.server.close(done));
    if (workingDirectory) rmSync(workingDirectory, { recursive: true });
  });

  it('opens a merchant only after both transactions are final', async () => {
    const session = await signUp();
    const created = await createMerchant(session.token);
    expect(created).toMatchObject({
      status: 201,
      body: {
        status: 'PENDING',
        wallet: { ready: false },
        provisioning: { status: 'PENDING' },
      },
    });
    expect(kms.keys.size).toBe(1);
    const { merchantId, wallet, provisioning } = created.body;
    const readMerchant = (token: string) =>
      call('GET', `/v1/merchants/${merchantId}`, { token });
    const readOperation = (token: string) =>
      call('GET', `/v1/operations/${provisioning.operationId}`, { token });
    const progress = ({ body }: Reply) => [
      body.status,
      ...body.steps.map((step: { status: string }) => step.status),
    ];
    const pending = {
      status: 200,
      body: {
        merchantId,
        status: 'PENDING',
        activatedAt: null,
        wallet: { address: wallet.address, ready: false },
      },
    };
    expect(await readMerchant(session.token)).toMatchObject(pending);

    const refreshed = await call('POST', '/api/v1/auth/refresh', {
      cookie: session.cookie,
    });
    expect(refreshed.status).toBe(200);
    const { token } = rememberTokens(refreshed);
    const claims = JSON.parse(
      Buffer.from(token.split('.')[1], 'base64url').toString(),
    );
    expect(Object.values(claims)).toContain(merchantId);
    expect(await createCouponType(token)).toMatchObject({
      status: 422,
      body: { error: { code: 'MERCHANT_WALLET_NOT_READY' } },
    });

    // Stopping the Worker after step 1 holds the journey between the two transactions.
    start('worker');
    await eventually(
      () => readOperation(token),
      (reply) => reply.body.steps[0].status !== 'PENDING',
    );
    await stop('worker');
    const between = await eventually(
      () => readOperation(token),
      (reply) => reply.body.steps[0].status === 'FINALIZED',
    );
    expect(progress(between)).toEqual(['SUBMITTED', 'FINALIZED', 'PENDING']);
    expect(await readMerchant(token)).toMatchObject(pending);
    expect(await marketplace.isWhitelisted(wallet.address)).toBe(true);
    expect(
      await coupon.isApprovedForAll(
        wallet.address,
        await marketplace.getAddress(),
      ),
    ).toBe(false);

    start('worker');
    const active = await eventually(
      () => readMerchant(token),
      (reply) => reply.body.status !== 'PENDING',
    );
    expect(active.body).toMatchObject({
      status: 'ACTIVE',
      activatedAt: expect.any(String),
      wallet: { address: wallet.address, ready: true },
    });
    expect(progress(await readOperation(token))).toEqual([
      'FINALIZED',
      'FINALIZED',
      'FINALIZED',
    ]);
    expect(
      await coupon.isApprovedForAll(
        wallet.address,
        await marketplace.getAddress(),
      ),
    ).toBe(true);
    expect((await createCouponType(token)).status).toBe(202);
  }, 90_000);

  it('activates a merchant in under 5 seconds plus the blocks it waits for, without retries', async () => {
    if (!running.has('worker')) start('worker');
    const { token } = await signUp();
    const firstBlock = await provider.getBlock('latest');
    const logStart = logs.length;
    const startedAt = Date.now();
    const { body } = await createMerchant(token);
    await eventually(
      () => call('GET', `/v1/merchants/${body.merchantId}`, { token }),
      (reply) => reply.body.status === 'ACTIVE',
    );
    const elapsed = Date.now() - startedAt;
    const blocks = (await provider.getBlockNumber()) - firstBlock.number;
    const blockMs = blocks ? elapsed / blocks : 0;
    // Each of the two transactions needs its own block and then the finality depth.
    const chainWait = 2 * (1 + finalityDepth) * blockMs;
    process.stdout.write(
      `Onboarding to ACTIVE: ${elapsed} ms over ${blocks} blocks\n`,
    );
    expect(elapsed - chainWait).toBeLessThan(5_000);

    const { rows } = await db.query(
      `SELECT to_status FROM operation_event
        WHERE operation_id = $1 ORDER BY seq`,
      [body.provisioning.operationId],
    );
    expect(rows.map((row) => row.to_status)).toEqual([
      'PENDING',
      'SUBMITTED',
      'CONFIRMED',
      'FINALIZED',
    ]);
    expect(logs.slice(logStart)).not.toMatch(/failed|rejected|retry/i);
  }, 60_000);

  it('writes no password, private key or token to any log', () => {
    for (const { privateKeyHex } of kms.keys.values())
      secrets.add(privateKeyHex.replace(/^0x/, ''));
    expect(kms.keys.size).toBeGreaterThan(0);
    expect(secrets.size).toBeGreaterThanOrEqual(11);
    // Proves that the output of all three processes was captured.
    expect(logs).toContain('AppModule');
    expect(logs).toContain('WorkerModule');
    expect(logs).toContain('indexer_batch_committed');
    // Counts only, so a failure does not print the secret itself.
    expect([...secrets].filter((secret) => logs.includes(secret)).length).toBe(
      0,
    );
  });
});
