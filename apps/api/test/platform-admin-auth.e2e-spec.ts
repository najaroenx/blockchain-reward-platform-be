import { spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { Readable } from 'node:stream';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { Argon2PasswordHasher } from '../src/auth/infrastructure/hashing/argon2-password-hasher';
import {
  CliInputStream,
  runPlatformAdminCli,
} from '../../../scripts/platform-admin';

const PASSWORD = 'platform-operator-strong-secret';
const testSigningKey = generateKeyPairSync('ec', {
  namedCurve: 'P-256',
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

function shortId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

function identifierHash(value: string): string {
  return `0x${createHash('sha256').update(value).digest('hex')}`;
}

function runCliSubprocess(
  args: readonly string[],
  stdinText?: string,
  envOverrides: NodeJS.ProcessEnv = {},
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const repoRoot = resolve(__dirname, '../../..');
  const tsNodeBin = resolve(repoRoot, 'node_modules/.bin/ts-node');
  const scriptPath = resolve(repoRoot, 'scripts/platform-admin.ts');

  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(
      tsNodeBin,
      ['-r', 'tsconfig-paths/register', scriptPath, ...args],
      {
        cwd: repoRoot,
        env: {
          ...process.env,
          ...envOverrides,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', rejectPromise);
    child.on('close', (code) => {
      resolvePromise({ code, stdout, stderr });
    });

    if (stdinText !== undefined) {
      child.stdin.write(stdinText);
    }
    child.stdin.end();
  });
}

describe('Platform admin CLI and authorization (e2e)', () => {
  let app: INestApplication;
  let dataSource: DataSource;
  const createdUsernames: string[] = [];
  const createdPlatformIds: string[] = [];
  const merchantId = shortId('mch');
  const merchantAdminId = shortId('adm');
  const merchantEmail = `merchant-${randomUUID()}@shop.co.th`;

  beforeAll(async () => {
    const envRestore = jest.replaceProperty(process, 'env', {
      ...process.env,
      APP_ENV: 'test',
      AUTH_SIGNING_PRIVATE_KEY_PEM:
        process.env.AUTH_SIGNING_PRIVATE_KEY_PEM ?? testSigningKey.privateKey,
      LOGIN_IP_LIMIT: '200',
      TRUSTED_PROXY_ADDRESSES: '127.0.0.1',
    });
    try {
      const moduleRef = await Test.createTestingModule({
        imports: [AppModule],
      }).compile();
      app = moduleRef.createNestApplication({ logger: false });
      await app.init();
      dataSource = app.get(DataSource);
    } finally {
      envRestore.restore();
    }

    const passwordHash = await new Argon2PasswordHasher().hash(PASSWORD);
    await dataSource.query(
      "INSERT INTO merchant (id, name, status, activated_at) VALUES ($1, 'Platform CLI Test', 'ACTIVE', now())",
      [merchantId],
    );
    await dataSource.query(
      `INSERT INTO merchant_admin
         (id, merchant_id, email, email_normalized, password_hash, display_name)
       VALUES ($1, $2, $3, $3, $4, 'Shop Admin')`,
      [merchantAdminId, merchantId, merchantEmail, passwordHash],
    );
  });

  afterAll(async () => {
    if (dataSource) {
      if (createdUsernames.length > 0) {
        const rows = await dataSource.query<Array<{ id: string }>>(
          'SELECT id FROM platform_admin WHERE username = ANY($1::text[])',
          [createdUsernames],
        );
        for (const r of rows) {
          if (!createdPlatformIds.includes(r.id)) {
            createdPlatformIds.push(r.id);
          }
        }
      }

      if (createdPlatformIds.length > 0) {
        const scopes = createdPlatformIds.map(
          (id) => `platform:${id}:POST:/v1/deposits`,
        );
        await dataSource.query(
          'DELETE FROM idempotency_key WHERE scope = ANY($1::text[])',
          [scopes],
        );
        await dataSource.query(
          "DELETE FROM thb_deposit WHERE holder_kind = 'MERCHANT' AND holder_id = $1",
          [merchantId],
        );
        await dataSource.query(
          'DELETE FROM auth_event WHERE subject_id = ANY($1::text[])',
          [createdPlatformIds],
        );
        await dataSource.query(
          'DELETE FROM auth_session WHERE platform_admin_id = ANY($1::text[])',
          [createdPlatformIds],
        );
        await dataSource.query(
          'DELETE FROM platform_admin WHERE id = ANY($1::text[])',
          [createdPlatformIds],
        );
      }

      const identifiers = [
        ...createdUsernames.map((u) => identifierHash(`platform:${u}`)),
        identifierHash(merchantEmail),
      ];
      await dataSource.query(
        'DELETE FROM login_lockout WHERE identifier_hash = ANY($1::text[])',
        [identifiers],
      );
      await dataSource.query(
        'DELETE FROM login_attempt WHERE identifier_hash = ANY($1::text[])',
        [identifiers],
      );
      await dataSource.query('DELETE FROM auth_event WHERE subject_id = $1', [
        merchantAdminId,
      ]);
      await dataSource.query(
        'DELETE FROM auth_session WHERE merchant_admin_id = $1',
        [merchantAdminId],
      );
      await dataSource.query('DELETE FROM merchant_admin WHERE id = $1', [
        merchantAdminId,
      ]);
      await dataSource.query('DELETE FROM merchant WHERE id = $1', [
        merchantId,
      ]);
    }
    await app?.close();
  });

  it('rejects --password flags, extra arguments, TTY stdin, short passwords, and duplicate usernames', async () => {
    const ttyInput = Object.assign(Readable.from([`${PASSWORD}\n`]), {
      isTTY: true,
    }) as CliInputStream;
    await expect(
      runPlatformAdminCli(['create', 'ops.tty'], process.env, ttyInput),
    ).rejects.toThrow(
      'Pass only "create <username>" and pipe the password via standard input.',
    );

    const flagAttempt = await runCliSubprocess(
      ['create', 'ops.flag', '--password', PASSWORD],
      `${PASSWORD}\n`,
    );
    expect(flagAttempt.code).toBe(1);
    expect(flagAttempt.stderr).toContain(
      'Pass only "create <username>" and pipe the password via standard input.',
    );
    expect(flagAttempt.stdout).not.toContain(PASSWORD);
    expect(flagAttempt.stderr).not.toContain(PASSWORD);

    await expect(
      runPlatformAdminCli(
        ['create', 'ops.short'],
        process.env,
        Readable.from(['too-short\n']),
      ),
    ).rejects.toThrow('Password must be between 12 and 256 characters.');

    await expect(
      runPlatformAdminCli(['disable', `missing.${randomUUID().slice(0, 8)}`]),
    ).rejects.toThrow('Platform administrator not found.');
  }, 30_000);

  it('provisions a platform admin via piped stdin subprocess, logs in without refresh cookie, enforces 403 on merchant admin deposits, locks after 5 bad attempts, and immediately revokes live bearer tokens on disable', async () => {
    const opsUsername = `ops.${randomUUID().slice(0, 8)}`;
    const lockUsername = `lock.${randomUUID().slice(0, 8)}`;
    createdUsernames.push(opsUsername, lockUsername);

    const created = await runCliSubprocess(
      ['create', `  ${opsUsername.toUpperCase()}  `],
      `${PASSWORD}\n`,
      { APP_ENV: 'production' },
    );
    expect(created.code).toBe(0);
    expect(created.stdout).toContain(
      `Created platform administrator ${opsUsername}`,
    );
    expect(created.stdout).not.toContain(PASSWORD);
    expect(created.stdout).not.toContain('$argon2id$');

    const duplicate = await runCliSubprocess(
      ['create', opsUsername],
      `${PASSWORD}\n`,
    );
    expect(duplicate.code).toBe(1);
    expect(duplicate.stderr).toContain(
      'Platform administrator username already exists.',
    );

    // Create second account via in-process CLI to exercise 5-strike lockout independently.
    let lockOutput = '';
    await runPlatformAdminCli(
      ['create', lockUsername],
      { ...process.env, APP_ENV: 'production' },
      Readable.from([`${PASSWORD}\n`]),
      {
        write: (chunk: string) => {
          lockOutput += chunk;
        },
      },
    );
    expect(lockOutput).toContain(
      `Created platform administrator ${lockUsername}`,
    );

    // Platform login succeeds with 200, PLATFORM_ADMIN subject, and NO Set-Cookie refresh token.
    const platformLogin = await request(app.getHttpServer())
      .post('/api/v1/auth/platform/login')
      .set('X-Forwarded-For', '203.0.113.200')
      .send({ username: opsUsername, password: PASSWORD })
      .expect(200);
    expect(platformLogin.body.subject.kind).toBe('PLATFORM_ADMIN');
    expect(platformLogin.headers['set-cookie']).toBeUndefined();
    const platformBearer = `Bearer ${platformLogin.body.accessToken}`;
    createdPlatformIds.push(platformLogin.body.subject.id);

    const activeSessions = await request(app.getHttpServer())
      .get('/api/v1/auth/sessions')
      .set('Authorization', platformBearer)
      .expect(200);
    expect(activeSessions.body.sessions).toHaveLength(1);

    // Merchant admin calling POST /api/v1/deposits receives 403 FORBIDDEN.
    const merchantLogin = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('X-Forwarded-For', '203.0.113.201')
      .send({ email: merchantEmail, password: PASSWORD })
      .expect(200);
    const merchantDeposit = await request(app.getHttpServer())
      .post('/api/v1/deposits')
      .set('Authorization', `Bearer ${merchantLogin.body.accessToken}`)
      .set('Idempotency-Key', randomUUID())
      .send({ merchantId, amount: '100.50' })
      .expect(403);
    expect(merchantDeposit.body.error.code).toBe('FORBIDDEN');

    // Platform admin can create a manual deposit before being disabled.
    const confirmedDeposit = await request(app.getHttpServer())
      .post('/api/v1/deposits')
      .set('Authorization', platformBearer)
      .set('Idempotency-Key', randomUUID())
      .send({ merchantId, amount: '100.50' })
      .expect(201);
    expect(confirmedDeposit.body.status).toBe('CONFIRMED');

    // 5 wrong password attempts -> 6th attempt (even with right password) returns 423 ACCOUNT_LOCKED with Retry-After.
    for (let i = 0; i < 5; i += 1) {
      await request(app.getHttpServer())
        .post('/api/v1/auth/platform/login')
        .set('X-Forwarded-For', `203.0.113.${210 + i}`)
        .send({ username: lockUsername, password: 'wrong-password-attempt' })
        .expect(401);
    }
    const sixthAttempt = await request(app.getHttpServer())
      .post('/api/v1/auth/platform/login')
      .set('X-Forwarded-For', '203.0.113.220')
      .send({ username: lockUsername, password: PASSWORD })
      .expect(423);
    expect(sixthAttempt.body.error.code).toBe('ACCOUNT_LOCKED');
    expect(Number(sixthAttempt.headers['retry-after'])).toBeGreaterThan(0);

    // Run scripts/platform-admin.ts disable <username> -> existing bearer token immediately receives 401 on /sessions and /deposits.
    const disabled = await runCliSubprocess(
      ['disable', opsUsername],
      undefined,
      { APP_ENV: 'production' },
    );
    expect(disabled.code).toBe(0);
    expect(disabled.stdout).toContain(
      `Disabled platform administrator ${opsUsername}`,
    );

    await request(app.getHttpServer())
      .get('/api/v1/auth/sessions')
      .set('Authorization', platformBearer)
      .expect(401);

    await request(app.getHttpServer())
      .post('/api/v1/deposits')
      .set('Authorization', platformBearer)
      .set('Idempotency-Key', randomUUID())
      .send({ merchantId, amount: '50.00' })
      .expect(401);

    await request(app.getHttpServer())
      .post('/api/v1/auth/platform/login')
      .set('X-Forwarded-For', '203.0.113.225')
      .send({ username: opsUsername, password: PASSWORD })
      .expect(401);
  }, 45_000);
});
