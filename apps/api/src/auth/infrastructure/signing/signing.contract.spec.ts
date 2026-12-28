import {
  createHash,
  createSign,
  generateKeyPairSync,
  KeyObject,
} from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  GetPublicKeyCommand,
  KMSClient,
  SignCommand,
} from '@aws-sdk/client-kms';
import { ApiEnvSchema, ConfigService } from '@app/config';
import { TokenVerificationErrorException } from '../../application/exceptions/auth.exceptions';
import { TokenSignerPort } from '../../application/ports/token-signer.port';
import { TokenVerifierPort } from '../../application/ports/token-verifier.port';
import { Subject } from '../../domain/subject';
import { PublicJwk } from '../../application/ports/public-jwks.port';
import { toPublicJwk } from './jwk.util';
import { base64url, signToken } from './jwt';
import { KmsTokenSigner } from './kms-token-signer';
import { LocalPemTokenSigner } from './local-pem-token-signer';
import { buildSigningAdapters } from './token-signing.provider';
import { Es256TokenVerifier } from './token-verifier';
import {
  fetchVaultTransitPublicKeys,
  VaultFetch,
  VaultTransitOptions,
  VaultTransitTokenSigner,
} from './vault-transit-token-signer';

const SUBJECT: Subject = {
  kind: 'MERCHANT_ADMIN',
  id: 'adm_1',
  merchantId: 'mch_1',
};
const SESSION_ID = 'ses_abc123';
const ACCESS_TOKEN_TTL_SECONDS = 3_600;
const DATABASE_URL = 'postgresql://localhost/test';
const PROD_BINDING = {
  AUTH_JWT_ISSUER: 'reward-platform',
  AUTH_JWT_AUDIENCE: 'reward-platform-api',
};

interface KeyPair {
  readonly privateKey: KeyObject;
  readonly publicKey: KeyObject;
}

interface AdapterBundle {
  readonly signer: TokenSignerPort;
  readonly verifier: TokenVerifierPort;
  readonly publicKey: KeyObject;
  readonly privateKey: KeyObject;
  readonly jwk: PublicJwk;
}

type FakeKmsEntry =
  | KeyPair
  | { readonly error: Error }
  | { readonly emptyPublicKey: true };

class FakeMultiKeyKmsClient {
  constructor(private readonly keys: ReadonlyMap<string, FakeKmsEntry>) {}

  async send(command: SignCommand | GetPublicKeyCommand): Promise<unknown> {
    if (command instanceof SignCommand) {
      const keyId = command.input.KeyId ?? '';
      const entry = this.keys.get(keyId);
      if (!entry || 'error' in entry || 'emptyPublicKey' in entry) {
        throw new Error(`Unable to sign with key "${keyId}"`);
      }
      if (!command.input.Message) {
        throw new Error('missing Message');
      }
      const signer = createSign('SHA256');
      signer.update(Buffer.from(command.input.Message));
      signer.end();
      const signature = signer.sign(entry.privateKey);
      return { Signature: signature };
    }
    if (command instanceof GetPublicKeyCommand) {
      const keyId = command.input.KeyId ?? '';
      const entry = this.keys.get(keyId);
      if (!entry) {
        throw new Error(`NotFoundException: key ${keyId} not found`);
      }
      if ('error' in entry) {
        throw entry.error;
      }
      if ('emptyPublicKey' in entry) {
        return { PublicKey: undefined };
      }
      return {
        PublicKey: entry.publicKey.export({
          format: 'der',
          type: 'spki',
        }),
      };
    }
    throw new Error('unexpected command');
  }
}

function createFakeVaultFetch(
  versions: Readonly<Record<number, KeyPair>>,
  expectedToken: string,
  keyName: string,
  options?: {
    readonly keyType?: string;
    readonly latestVersion?: number;
    readonly minAvailableVersion?: number;
    readonly minDecryptionVersion?: number;
  },
): VaultFetch {
  const keyType = options?.keyType ?? 'ecdsa-p256';
  const versionNumbers = Object.keys(versions)
    .map(Number)
    .sort((a, b) => a - b);
  const latestVersion =
    options?.latestVersion ?? versionNumbers[versionNumbers.length - 1] ?? 1;

  return async (url: string, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    if (headers['X-Vault-Token'] !== expectedToken) {
      return {
        ok: false,
        status: 403,
        json: async () => ({ errors: ['permission denied'] }),
      };
    }
    if (url.endsWith(`/v1/transit/keys/${encodeURIComponent(keyName)}`)) {
      const keysPayload: Record<string, { public_key: string }> = {};
      for (const ver of versionNumbers) {
        keysPayload[String(ver)] = {
          public_key: versions[ver].publicKey
            .export({ format: 'pem', type: 'spki' })
            .toString(),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            type: keyType,
            latest_version: latestVersion,
            min_available_version: options?.minAvailableVersion ?? 0,
            min_decryption_version: options?.minDecryptionVersion ?? 1,
            keys: keysPayload,
          },
        }),
      };
    }
    if (
      url.endsWith(
        `/v1/transit/sign/${encodeURIComponent(keyName)}/sha2-256`,
      ) &&
      init?.method === 'POST'
    ) {
      const body = JSON.parse(String(init.body)) as {
        input: string;
        key_version: number;
        marshaling_algorithm: string;
      };
      expect(body.marshaling_algorithm).toBe('asn1');
      const pair = versions[body.key_version];
      if (!pair) {
        return {
          ok: false,
          status: 400,
          json: async () => ({ errors: ['invalid key_version'] }),
        };
      }
      const signer = createSign('SHA256');
      signer.update(Buffer.from(body.input, 'base64'));
      signer.end();
      const der = signer.sign(pair.privateKey);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            signature: `vault:v${body.key_version}:${der.toString('base64')}`,
            key_version: body.key_version,
          },
        }),
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
}

async function buildLocalAdapters(): Promise<AdapterBundle> {
  const { privateKey, publicKey } = generateKeyPairSync('ec', {
    namedCurve: 'P-256',
  });
  const jwk = toPublicJwk(publicKey);
  return {
    signer: new LocalPemTokenSigner(privateKey),
    verifier: new Es256TokenVerifier(publicKey),
    publicKey,
    privateKey,
    jwk,
  };
}

async function buildKmsAdapters(): Promise<AdapterBundle> {
  const keyPair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const client = new FakeMultiKeyKmsClient(
    new Map([['fake-key-id', keyPair]]),
  ) as unknown as KMSClient;
  const jwk = toPublicJwk(keyPair.publicKey);
  return {
    signer: new KmsTokenSigner(client, 'fake-key-id', jwk.kid),
    verifier: new Es256TokenVerifier(keyPair.publicKey),
    publicKey: keyPair.publicKey,
    privateKey: keyPair.privateKey,
    jwk,
  };
}

async function buildVaultAdapters(): Promise<AdapterBundle> {
  const keyPair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const options: VaultTransitOptions = {
    addr: 'http://127.0.0.1:8200/',
    token: 's.secret-vault-token-value',
    keyName: 'auth-jwt',
  };
  const fakeFetch = createFakeVaultFetch(
    { 1: keyPair },
    options.token,
    options.keyName,
  );
  const { signingVersion, publicKey, jwk } = await fetchVaultTransitPublicKeys(
    options,
    fakeFetch,
  );
  return {
    signer: new VaultTransitTokenSigner(
      options,
      signingVersion,
      jwk.kid,
      undefined,
      fakeFetch,
    ),
    verifier: new Es256TokenVerifier(publicKey),
    publicKey,
    privateKey: keyPair.privateKey,
    jwk,
  };
}

describe.each([
  ['local PEM', buildLocalAdapters],
  ['KMS (mocked DER)', buildKmsAdapters],
  ['Vault Transit (mocked HTTP returning real DER)', buildVaultAdapters],
])('%s signing adapter', (_name, build) => {
  it('signs a token with RFC 7638 kid that the matching verifier accepts', async () => {
    const { signer, verifier, jwk } = await build();
    const token = await signer.sign(
      SUBJECT,
      SESSION_ID,
      ACCESS_TOKEN_TTL_SECONDS,
    );
    const [headerB64] = token.split('.');
    const header = JSON.parse(
      Buffer.from(headerB64, 'base64url').toString('utf8'),
    ) as Record<string, unknown>;

    expect(header).toEqual({
      alg: 'ES256',
      typ: 'JWT',
      kid: jwk.kid,
    });
    expect(jwk.kid).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const verified = await verifier.verify(token);
    expect(verified.subject).toEqual(SUBJECT);
    expect(verified.sessionId).toBe(SESSION_ID);
  });

  it('writes the requested lifetime into the signed claims', async () => {
    const now = 1_800_000_000;
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now * 1_000);
    try {
      const { signer, verifier } = await build();
      const token = await signer.sign(
        SUBJECT,
        SESSION_ID,
        ACCESS_TOKEN_TTL_SECONDS,
      );
      const [, payload] = token.split('.');
      const claims: unknown = JSON.parse(
        Buffer.from(payload, 'base64url').toString('utf8'),
      );

      expect(claims).toMatchObject({
        iat: now,
        exp: now + ACCESS_TOKEN_TTL_SECONDS,
      });
      await expect(verifier.verify(token)).resolves.toMatchObject({
        sessionId: SESSION_ID,
      });
    } finally {
      clock.mockRestore();
    }
  });

  it('rejects a token whose signature was tampered with', async () => {
    const { signer, verifier } = await build();
    const token = await signer.sign(
      SUBJECT,
      SESSION_ID,
      ACCESS_TOKEN_TTL_SECONDS,
    );
    const [header, payload, signature] = token.split('.');
    const tamperedChar = signature[0] === 'A' ? 'B' : 'A';
    const tampered = `${header}.${payload}.${tamperedChar}${signature.slice(
      1,
    )}`;

    await expect(verifier.verify(tampered)).rejects.toBeInstanceOf(
      TokenVerificationErrorException,
    );
  });

  it('rejects a malformed token', async () => {
    const { verifier } = await build();
    await expect(verifier.verify('not-a-jwt')).rejects.toBeInstanceOf(
      TokenVerificationErrorException,
    );
  });

  it('rejects a token without a kid header under BE-0395 strict kid selection', async () => {
    const { verifier, privateKey } = await build();
    const kidlessToken = await signToken(
      SUBJECT,
      SESSION_ID,
      ACCESS_TOKEN_TTL_SECONDS,
      (signingInput) => {
        const rawSigner = createSign('SHA256');
        rawSigner.update(signingInput);
        rawSigner.end();
        return Promise.resolve(
          rawSigner.sign({ key: privateKey, dsaEncoding: 'ieee-p1363' }),
        );
      },
    );

    const [headerB64] = kidlessToken.split('.');
    const header = JSON.parse(
      Buffer.from(headerB64, 'base64url').toString('utf8'),
    ) as Record<string, unknown>;
    expect(header.kid).toBeUndefined();

    await expect(verifier.verify(kidlessToken)).rejects.toBeInstanceOf(
      TokenVerificationErrorException,
    );
  });

  it.each(['', '__proto__', 'constructor', 'toString', 'unknown-kid-value'])(
    'rejects a token carrying invalid or unknown kid %p',
    async (badKid) => {
      const { verifier, privateKey } = await build();
      const wrongKidToken = await signToken(
        SUBJECT,
        SESSION_ID,
        ACCESS_TOKEN_TTL_SECONDS,
        (signingInput) => {
          const rawSigner = createSign('SHA256');
          rawSigner.update(signingInput);
          rawSigner.end();
          return Promise.resolve(
            rawSigner.sign({ key: privateKey, dsaEncoding: 'ieee-p1363' }),
          );
        },
        undefined,
        badKid,
      );

      await expect(verifier.verify(wrongKidToken)).rejects.toBeInstanceOf(
        TokenVerificationErrorException,
      );
    },
  );
});

describe('RFC 7638 JWK thumbprint and startup key validation', () => {
  it('computes a deterministic 43-char RFC 7638 kid and distinct kids across keys without private fields', () => {
    const pairA = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const pairB = generateKeyPairSync('ec', { namedCurve: 'P-256' });

    const jwkA1 = toPublicJwk(pairA.publicKey);
    const jwkA2 = toPublicJwk(pairA.publicKey);
    const jwkB = toPublicJwk(pairB.publicKey);

    const exported = pairA.publicKey.export({ format: 'jwk' });
    const expectedKid = createHash('sha256')
      .update(
        JSON.stringify({
          crv: 'P-256',
          kty: 'EC',
          x: exported.x,
          y: exported.y,
        }),
        'utf8',
      )
      .digest('base64url');

    expect(jwkA1).toEqual(jwkA2);
    expect(jwkA1.kid).toBe(expectedKid);
    expect(jwkA1.kid).toHaveLength(43);
    expect(jwkA1.kid).not.toBe(jwkB.kid);
    expect('d' in (jwkA1 as unknown as Record<string, unknown>)).toBe(false);
    expect(Object.isFrozen(jwkA1)).toBe(true);
  });

  it('rejects a token signed by one key when verified against an unrelated key', async () => {
    const { signer } = await buildLocalAdapters();
    const { verifier: unrelatedVerifier } = await buildLocalAdapters();

    const token = await signer.sign(
      SUBJECT,
      SESSION_ID,
      ACCESS_TOKEN_TTL_SECONDS,
    );

    await expect(unrelatedVerifier.verify(token)).rejects.toBeInstanceOf(
      TokenVerificationErrorException,
    );
  });

  it('fails fast at startup on non-P-256 keys (RSA and EC P-384) without leaking key material or tokens', async () => {
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const p384 = generateKeyPairSync('ec', { namedCurve: 'P-384' });

    expect(() => toPublicJwk(rsa.publicKey)).toThrow(
      'JWT signing requires an EC P-256 key',
    );
    expect(() => toPublicJwk(p384.publicKey)).toThrow(
      'JWT signing requires an EC P-256 key',
    );
    expect(() => new LocalPemTokenSigner(p384.privateKey)).toThrow(
      'JWT signing requires an EC P-256 key',
    );
    expect(() => new Es256TokenVerifier(rsa.publicKey)).toThrow(
      'JWT signing requires an EC P-256 key',
    );

    const p384Pem = p384.privateKey
      .export({ format: 'pem', type: 'pkcs8' })
      .toString();
    const localConfig = new ConfigService(
      ApiEnvSchema.parse({
        DATABASE_URL: 'postgresql://localhost/test',
        APP_ENV: 'test',
        AUTH_SIGNING_PRIVATE_KEY_PEM: p384Pem,
      }),
    );
    await expect(buildSigningAdapters(localConfig)).rejects.toThrow(
      'JWT signing requires an EC P-256 key',
    );

    const secretToken = 's.super-secret-vault-token';
    const vaultOpts: VaultTransitOptions = {
      addr: 'http://127.0.0.1:8200',
      token: secretToken,
      keyName: 'wrong-curve-key',
    };
    const wrongTypeFetch = createFakeVaultFetch(
      { 1: p384 },
      secretToken,
      'wrong-curve-key',
      { keyType: 'ecdsa-p384' },
    );
    await expect(
      fetchVaultTransitPublicKeys(vaultOpts, wrongTypeFetch),
    ).rejects.toThrow('JWT signing requires an EC P-256 key');

    const badAuthFetch = createFakeVaultFetch(
      { 1: p384 },
      'different-token',
      'wrong-curve-key',
    );
    await expect(
      fetchVaultTransitPublicKeys(vaultOpts, badAuthFetch),
    ).rejects.toThrow(/status 403/);
    try {
      await fetchVaultTransitPublicKeys(vaultOpts, badAuthFetch);
    } catch (err) {
      expect((err as Error).message).not.toContain(secretToken);
    }

    expect(() => new Es256TokenVerifier([])).toThrow(
      'Es256TokenVerifier requires at least one public key',
    );
  });

  it('fails fast naming the offending key or version when any secondary KMS, Vault, or PEM verification key is invalid', async () => {
    const validKey = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const rsaKey = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const p384Key = generateKeyPairSync('ec', { namedCurve: 'P-384' });

    const kmsConfig = new ConfigService(
      ApiEnvSchema.parse({
        DATABASE_URL,
        APP_ENV: 'production',
        AUTH_SIGNING_KEY_ID:
          'arn:aws:kms:ap-southeast-1:111111111111:key/key-a',
        AUTH_SIGNING_KMS_REGION: 'ap-southeast-1',
        AUTH_VERIFYING_KEY_IDS:
          'arn:aws:kms:ap-southeast-1:111111111111:key/key-b',
        ...PROD_BINDING,
      }),
    );

    const failingSecondaryClient = new FakeMultiKeyKmsClient(
      new Map<string, FakeKmsEntry>([
        ['arn:aws:kms:ap-southeast-1:111111111111:key/key-a', validKey],
        [
          'arn:aws:kms:ap-southeast-1:111111111111:key/key-b',
          { error: new Error('AccessDeniedException') },
        ],
      ]),
    ) as unknown as KMSClient;
    await expect(
      buildSigningAdapters(kmsConfig, {
        kmsClientFactory: () => failingSecondaryClient,
      }),
    ).rejects.toThrow(
      /arn:aws:kms:ap-southeast-1:111111111111:key\/key-b.*AccessDeniedException/,
    );

    const emptySecondaryClient = new FakeMultiKeyKmsClient(
      new Map<string, FakeKmsEntry>([
        ['arn:aws:kms:ap-southeast-1:111111111111:key/key-a', validKey],
        [
          'arn:aws:kms:ap-southeast-1:111111111111:key/key-b',
          { emptyPublicKey: true },
        ],
      ]),
    ) as unknown as KMSClient;
    await expect(
      buildSigningAdapters(kmsConfig, {
        kmsClientFactory: () => emptySecondaryClient,
      }),
    ).rejects.toThrow(
      'KMS did not return a public key for "arn:aws:kms:ap-southeast-1:111111111111:key/key-b"',
    );

    const rsaSecondaryClient = new FakeMultiKeyKmsClient(
      new Map([
        ['arn:aws:kms:ap-southeast-1:111111111111:key/key-a', validKey],
        ['arn:aws:kms:ap-southeast-1:111111111111:key/key-b', rsaKey],
      ]),
    ) as unknown as KMSClient;
    await expect(
      buildSigningAdapters(kmsConfig, {
        kmsClientFactory: () => rsaSecondaryClient,
      }),
    ).rejects.toThrow(
      'KMS key "arn:aws:kms:ap-southeast-1:111111111111:key/key-b": JWT signing requires an EC P-256 key',
    );

    const secretVaultToken = 's.never-leak-this-vault-token';
    const vaultMissingVerConfig = new ConfigService(
      ApiEnvSchema.parse({
        DATABASE_URL,
        APP_ENV: 'production',
        AUTH_VAULT_ADDR: 'http://127.0.0.1:8200',
        AUTH_VAULT_TOKEN: secretVaultToken,
        AUTH_VAULT_TRANSIT_KEY: 'auth-rot-key',
        AUTH_VAULT_SIGNING_VERSION: '1',
        AUTH_VAULT_VERIFYING_VERSIONS: '1,3',
        ...PROD_BINDING,
      }),
    );
    const missingVerFetch = createFakeVaultFetch(
      { 1: validKey, 2: validKey },
      secretVaultToken,
      'auth-rot-key',
    );
    try {
      await buildSigningAdapters(vaultMissingVerConfig, {
        vaultFetch: missingVerFetch,
      });
      throw new Error('expected buildSigningAdapters to fail');
    } catch (err) {
      const msg = (err as Error).message;
      expect(msg).toContain(
        'Vault Transit key "auth-rot-key" version 3 did not return a public key',
      );
      expect(msg).not.toContain(secretVaultToken);
    }

    const vaultBadSecondaryFetch = createFakeVaultFetch(
      { 1: validKey, 2: p384Key },
      secretVaultToken,
      'auth-rot-key',
    );
    const vaultAutoConfig = new ConfigService(
      ApiEnvSchema.parse({
        DATABASE_URL,
        APP_ENV: 'production',
        AUTH_VAULT_ADDR: 'http://127.0.0.1:8200',
        AUTH_VAULT_TOKEN: secretVaultToken,
        AUTH_VAULT_TRANSIT_KEY: 'auth-rot-key',
        ...PROD_BINDING,
      }),
    );
    try {
      await buildSigningAdapters(vaultAutoConfig, {
        vaultFetch: vaultBadSecondaryFetch,
      });
      throw new Error('expected buildSigningAdapters to fail');
    } catch (err) {
      const msg = (err as Error).message;
      expect(msg).toContain(
        'Vault Transit key "auth-rot-key" version 2: JWT signing requires an EC P-256 key',
      );
      expect(msg).not.toContain(secretVaultToken);
    }

    const pemSecondaryP384Config = new ConfigService(
      ApiEnvSchema.parse({
        DATABASE_URL,
        APP_ENV: 'test',
        AUTH_SIGNING_PRIVATE_KEY_PEM: validKey.privateKey
          .export({ format: 'pem', type: 'pkcs8' })
          .toString(),
        AUTH_VERIFYING_PUBLIC_KEYS_PEM: p384Key.publicKey
          .export({ format: 'pem', type: 'spki' })
          .toString(),
      }),
    );
    await expect(buildSigningAdapters(pemSecondaryP384Config)).rejects.toThrow(
      'AUTH_VERIFYING_PUBLIC_KEYS_PEM key #1: JWT signing requires an EC P-256 key',
    );
  });
});

describe('4-stage zero-downtime key rotation and kid-swap defense', () => {
  const keyA = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const keyB = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwkA = toPublicJwk(keyA.publicKey);
  const jwkB = toPublicJwk(keyB.publicKey);

  function tokenKid(token: string): string {
    const [headerB64] = token.split('.');
    const header = JSON.parse(
      Buffer.from(headerB64, 'base64url').toString('utf8'),
    ) as { kid: string };
    return header.kid;
  }

  it('executes Stages 1..4 cleanly for Vault Transit (including min_decryption_version retirement)', async () => {
    const token = 's.vault-rotation-token';
    const keyName = 'auth-jwt';

    // Stage 1: only v1 exists
    const stage1 = await buildSigningAdapters(
      new ConfigService(
        ApiEnvSchema.parse({
          DATABASE_URL,
          APP_ENV: 'production',
          AUTH_VAULT_ADDR: 'http://127.0.0.1:8200',
          AUTH_VAULT_TOKEN: token,
          AUTH_VAULT_TRANSIT_KEY: keyName,
          ...PROD_BINDING,
        }),
      ),
      { vaultFetch: createFakeVaultFetch({ 1: keyA }, token, keyName) },
    );
    expect(stage1.publicJwks).toEqual([jwkA]);
    const tokenV1 = await stage1.signer.sign(
      SUBJECT,
      SESSION_ID,
      ACCESS_TOKEN_TTL_SECONDS,
    );
    expect(tokenKid(tokenV1)).toBe(jwkA.kid);
    await expect(stage1.verifier.verify(tokenV1)).resolves.toMatchObject({
      sessionId: SESSION_ID,
    });

    // Stage 2: v2 rotated in Vault, signing pinned to v1, verifying v1+v2
    const stage2Fetch = createFakeVaultFetch(
      { 1: keyA, 2: keyB },
      token,
      keyName,
    );
    const stage2 = await buildSigningAdapters(
      new ConfigService(
        ApiEnvSchema.parse({
          DATABASE_URL,
          APP_ENV: 'production',
          AUTH_VAULT_ADDR: 'http://127.0.0.1:8200',
          AUTH_VAULT_TOKEN: token,
          AUTH_VAULT_TRANSIT_KEY: keyName,
          AUTH_VAULT_SIGNING_VERSION: '1',
          ...PROD_BINDING,
        }),
      ),
      { vaultFetch: stage2Fetch },
    );
    expect(stage2.publicJwks.map((k) => k.kid)).toEqual([jwkA.kid, jwkB.kid]);
    const stage2Minted = await stage2.signer.sign(
      SUBJECT,
      SESSION_ID,
      ACCESS_TOKEN_TTL_SECONDS,
    );
    expect(tokenKid(stage2Minted)).toBe(jwkA.kid);
    await expect(stage2.verifier.verify(tokenV1)).resolves.toMatchObject({
      sessionId: SESSION_ID,
    });

    // Stage 3: signing switched to v2, verifying v1+v2
    const stage3 = await buildSigningAdapters(
      new ConfigService(
        ApiEnvSchema.parse({
          DATABASE_URL,
          APP_ENV: 'production',
          AUTH_VAULT_ADDR: 'http://127.0.0.1:8200',
          AUTH_VAULT_TOKEN: token,
          AUTH_VAULT_TRANSIT_KEY: keyName,
          AUTH_VAULT_SIGNING_VERSION: '2',
          AUTH_VAULT_VERIFYING_VERSIONS: '1,2',
          ...PROD_BINDING,
        }),
      ),
      { vaultFetch: stage2Fetch },
    );
    expect(stage3.publicJwks.map((k) => k.kid)).toEqual([jwkB.kid, jwkA.kid]);
    const tokenV2 = await stage3.signer.sign(
      SUBJECT,
      SESSION_ID,
      ACCESS_TOKEN_TTL_SECONDS,
    );
    expect(tokenKid(tokenV2)).toBe(jwkB.kid);
    await expect(stage2.verifier.verify(tokenV2)).resolves.toMatchObject({
      sessionId: SESSION_ID,
    });
    await expect(stage3.verifier.verify(tokenV1)).resolves.toMatchObject({
      sessionId: SESSION_ID,
    });
    await expect(stage3.verifier.verify(tokenV2)).resolves.toMatchObject({
      sessionId: SESSION_ID,
    });

    // Stage 4a: retire v1 via AUTH_VAULT_VERIFYING_VERSIONS=2
    const stage4Explicit = await buildSigningAdapters(
      new ConfigService(
        ApiEnvSchema.parse({
          DATABASE_URL,
          APP_ENV: 'production',
          AUTH_VAULT_ADDR: 'http://127.0.0.1:8200',
          AUTH_VAULT_TOKEN: token,
          AUTH_VAULT_TRANSIT_KEY: keyName,
          AUTH_VAULT_SIGNING_VERSION: '2',
          AUTH_VAULT_VERIFYING_VERSIONS: '2',
          ...PROD_BINDING,
        }),
      ),
      { vaultFetch: stage2Fetch },
    );
    expect(stage4Explicit.publicJwks).toEqual([jwkB]);
    await expect(
      stage4Explicit.verifier.verify(tokenV1),
    ).rejects.toBeInstanceOf(TokenVerificationErrorException);
    await expect(
      stage4Explicit.verifier.verify(tokenV2),
    ).resolves.toMatchObject({ sessionId: SESSION_ID });

    // Stage 4b: retire v1 via Vault min_decryption_version=2 with AUTH_VAULT_VERIFYING_VERSIONS omitted
    const stage4Floor = await buildSigningAdapters(
      new ConfigService(
        ApiEnvSchema.parse({
          DATABASE_URL,
          APP_ENV: 'production',
          AUTH_VAULT_ADDR: 'http://127.0.0.1:8200',
          AUTH_VAULT_TOKEN: token,
          AUTH_VAULT_TRANSIT_KEY: keyName,
          ...PROD_BINDING,
        }),
      ),
      {
        vaultFetch: createFakeVaultFetch({ 1: keyA, 2: keyB }, token, keyName, {
          minDecryptionVersion: 2,
        }),
      },
    );
    expect(stage4Floor.publicJwks).toEqual([jwkB]);
    await expect(stage4Floor.verifier.verify(tokenV1)).rejects.toBeInstanceOf(
      TokenVerificationErrorException,
    );
    await expect(stage4Floor.verifier.verify(tokenV2)).resolves.toMatchObject({
      sessionId: SESSION_ID,
    });
  });

  it('executes Stages 1..4 cleanly for AWS KMS', async () => {
    const client = new FakeMultiKeyKmsClient(
      new Map([
        ['kms-key-a', keyA],
        ['kms-key-b', keyB],
      ]),
    ) as unknown as KMSClient;
    const deps = { kmsClientFactory: () => client };

    const stage1 = await buildSigningAdapters(
      new ConfigService(
        ApiEnvSchema.parse({
          DATABASE_URL,
          APP_ENV: 'production',
          AUTH_SIGNING_KEY_ID: 'kms-key-a',
          AUTH_SIGNING_KMS_REGION: 'ap-southeast-1',
          ...PROD_BINDING,
        }),
      ),
      deps,
    );
    expect(stage1.publicJwks).toEqual([jwkA]);
    const tokenA = await stage1.signer.sign(
      SUBJECT,
      SESSION_ID,
      ACCESS_TOKEN_TTL_SECONDS,
    );

    const stage2 = await buildSigningAdapters(
      new ConfigService(
        ApiEnvSchema.parse({
          DATABASE_URL,
          APP_ENV: 'production',
          AUTH_SIGNING_KEY_ID: 'kms-key-a',
          AUTH_SIGNING_KMS_REGION: 'ap-southeast-1',
          AUTH_VERIFYING_KEY_IDS: 'kms-key-a, kms-key-b',
          ...PROD_BINDING,
        }),
      ),
      deps,
    );
    expect(stage2.publicJwks.map((k) => k.kid)).toEqual([jwkA.kid, jwkB.kid]);

    const stage3 = await buildSigningAdapters(
      new ConfigService(
        ApiEnvSchema.parse({
          DATABASE_URL,
          APP_ENV: 'production',
          AUTH_SIGNING_KEY_ID: 'kms-key-b',
          AUTH_SIGNING_KMS_REGION: 'ap-southeast-1',
          AUTH_VERIFYING_KEY_IDS: 'kms-key-a',
          ...PROD_BINDING,
        }),
      ),
      deps,
    );
    expect(stage3.publicJwks.map((k) => k.kid)).toEqual([jwkB.kid, jwkA.kid]);
    const tokenB = await stage3.signer.sign(
      SUBJECT,
      SESSION_ID,
      ACCESS_TOKEN_TTL_SECONDS,
    );
    expect(tokenKid(tokenB)).toBe(jwkB.kid);
    await expect(stage2.verifier.verify(tokenB)).resolves.toMatchObject({
      sessionId: SESSION_ID,
    });
    await expect(stage3.verifier.verify(tokenA)).resolves.toMatchObject({
      sessionId: SESSION_ID,
    });
    await expect(stage3.verifier.verify(tokenB)).resolves.toMatchObject({
      sessionId: SESSION_ID,
    });

    const stage4 = await buildSigningAdapters(
      new ConfigService(
        ApiEnvSchema.parse({
          DATABASE_URL,
          APP_ENV: 'production',
          AUTH_SIGNING_KEY_ID: 'kms-key-b',
          AUTH_SIGNING_KMS_REGION: 'ap-southeast-1',
          ...PROD_BINDING,
        }),
      ),
      deps,
    );
    expect(stage4.publicJwks).toEqual([jwkB]);
    await expect(stage4.verifier.verify(tokenA)).rejects.toBeInstanceOf(
      TokenVerificationErrorException,
    );
    await expect(stage4.verifier.verify(tokenB)).resolves.toMatchObject({
      sessionId: SESSION_ID,
    });
  });

  it('executes Stages 1..4 cleanly for Local PEM', async () => {
    const privA = keyA.privateKey
      .export({ format: 'pem', type: 'pkcs8' })
      .toString();
    const pubA = keyA.publicKey
      .export({ format: 'pem', type: 'spki' })
      .toString();
    const privB = keyB.privateKey
      .export({ format: 'pem', type: 'pkcs8' })
      .toString();
    const pubB = keyB.publicKey
      .export({ format: 'pem', type: 'spki' })
      .toString();

    const stage1 = await buildSigningAdapters(
      new ConfigService(
        ApiEnvSchema.parse({
          DATABASE_URL,
          APP_ENV: 'test',
          AUTH_SIGNING_PRIVATE_KEY_PEM: privA,
        }),
      ),
    );
    const tokenA = await stage1.signer.sign(
      SUBJECT,
      SESSION_ID,
      ACCESS_TOKEN_TTL_SECONDS,
    );

    const stage2 = await buildSigningAdapters(
      new ConfigService(
        ApiEnvSchema.parse({
          DATABASE_URL,
          APP_ENV: 'test',
          AUTH_SIGNING_PRIVATE_KEY_PEM: privA,
          AUTH_VERIFYING_PUBLIC_KEYS_PEM: `${pubA}\n${pubB}`,
        }),
      ),
    );
    expect(stage2.publicJwks.map((k) => k.kid)).toEqual([jwkA.kid, jwkB.kid]);

    const stage3 = await buildSigningAdapters(
      new ConfigService(
        ApiEnvSchema.parse({
          DATABASE_URL,
          APP_ENV: 'test',
          AUTH_SIGNING_PRIVATE_KEY_PEM: privB,
          AUTH_VERIFYING_PUBLIC_KEYS_PEM: pubA,
        }),
      ),
    );
    const tokenB = await stage3.signer.sign(
      SUBJECT,
      SESSION_ID,
      ACCESS_TOKEN_TTL_SECONDS,
    );
    await expect(stage2.verifier.verify(tokenB)).resolves.toMatchObject({
      sessionId: SESSION_ID,
    });
    await expect(stage3.verifier.verify(tokenA)).resolves.toMatchObject({
      sessionId: SESSION_ID,
    });
    await expect(stage3.verifier.verify(tokenB)).resolves.toMatchObject({
      sessionId: SESSION_ID,
    });

    const stage4 = await buildSigningAdapters(
      new ConfigService(
        ApiEnvSchema.parse({
          DATABASE_URL,
          APP_ENV: 'test',
          AUTH_SIGNING_PRIVATE_KEY_PEM: privB,
        }),
      ),
    );
    expect(stage4.publicJwks).toEqual([jwkB]);
    await expect(stage4.verifier.verify(tokenA)).rejects.toBeInstanceOf(
      TokenVerificationErrorException,
    );
    await expect(stage4.verifier.verify(tokenB)).resolves.toMatchObject({
      sessionId: SESSION_ID,
    });
  });

  it('rejects kid-swap attacks when both Key A and Key B are loaded in the verifier', async () => {
    const dualVerifier = new Es256TokenVerifier([
      keyA.publicKey,
      keyB.publicKey,
    ]);

    // Attack 1: sign a header claiming Key B's kid using Key A's private key
    const forgedWithKeyBHeader = await new LocalPemTokenSigner(
      keyA.privateKey,
      undefined,
      jwkB.kid,
    ).sign(SUBJECT, SESSION_ID, ACCESS_TOKEN_TTL_SECONDS);

    await expect(
      dualVerifier.verify(forgedWithKeyBHeader),
    ).rejects.toBeInstanceOf(TokenVerificationErrorException);

    // Attack 2: take a valid token signed by Key A and mutate its header kid to Key B
    const validTokenA = await new LocalPemTokenSigner(keyA.privateKey).sign(
      SUBJECT,
      SESSION_ID,
      ACCESS_TOKEN_TTL_SECONDS,
    );
    const [, payloadB64, sigB64] = validTokenA.split('.');
    const swappedHeaderB64 = base64url(
      JSON.stringify({ alg: 'ES256', typ: 'JWT', kid: jwkB.kid }),
    );
    const headerMutated = `${swappedHeaderB64}.${payloadB64}.${sigB64}`;

    await expect(dualVerifier.verify(headerMutated)).rejects.toBeInstanceOf(
      TokenVerificationErrorException,
    );
  });

  it('verifies 1,000 tokens across 3 loaded keys with p99 < 2 ms and zero external calls', async () => {
    const keyC = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const singleVerifier = new Es256TokenVerifier(keyB.publicKey);
    const multiVerifier = new Es256TokenVerifier([
      keyA.publicKey,
      keyB.publicKey,
      keyC.publicKey,
    ]);
    const tokenB = await new LocalPemTokenSigner(keyB.privateKey).sign(
      SUBJECT,
      SESSION_ID,
      ACCESS_TOKEN_TTL_SECONDS,
    );

    // Warm up JIT before measuring
    for (let i = 0; i < 50; i += 1) {
      await singleVerifier.verify(tokenB);
      await multiVerifier.verify(tokenB);
    }

    const fetchSpy = jest.spyOn(global, 'fetch');
    try {
      const singleSamples: number[] = [];
      for (let i = 0; i < 1_000; i += 1) {
        const start = performance.now();
        await singleVerifier.verify(tokenB);
        singleSamples.push(performance.now() - start);
      }

      const multiSamples: number[] = [];
      for (let i = 0; i < 1_000; i += 1) {
        const start = performance.now();
        await multiVerifier.verify(tokenB);
        multiSamples.push(performance.now() - start);
      }

      expect(fetchSpy).not.toHaveBeenCalled();

      multiSamples.sort((a, b) => a - b);
      const p99 = multiSamples[Math.floor(multiSamples.length * 0.99)];
      expect(p99).toBeLessThan(2);

      const singleMean =
        singleSamples.reduce((sum, n) => sum + n, 0) / singleSamples.length;
      const multiMean =
        multiSamples.reduce((sum, n) => sum + n, 0) / multiSamples.length;
      expect(multiMean - singleMean).toBeLessThan(0.05);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
