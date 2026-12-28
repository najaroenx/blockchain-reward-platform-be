import {
  createHash,
  createSign,
  generateKeyPairSync,
  KeyObject,
} from 'node:crypto';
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
import { PublicJwk, toPublicJwk } from './jwk.util';
import { signToken } from './jwt';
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

interface AdapterBundle {
  readonly signer: TokenSignerPort;
  readonly verifier: TokenVerifierPort;
  readonly publicKey: KeyObject;
  readonly privateKey: KeyObject;
  readonly jwk: PublicJwk;
}

class FakeKmsClient {
  constructor(
    private readonly keyPair: { privateKey: KeyObject; publicKey: KeyObject },
  ) {}

  async send(command: SignCommand | GetPublicKeyCommand): Promise<unknown> {
    if (command instanceof SignCommand) {
      if (!command.input.Message) {
        throw new Error('missing Message');
      }
      const signer = createSign('SHA256');
      signer.update(Buffer.from(command.input.Message));
      signer.end();
      const signature = signer.sign(this.keyPair.privateKey);
      return { Signature: signature };
    }
    if (command instanceof GetPublicKeyCommand) {
      return {
        PublicKey: this.keyPair.publicKey.export({
          format: 'der',
          type: 'spki',
        }),
      };
    }
    throw new Error('unexpected command');
  }
}

function createFakeVaultFetch(
  keyPair: { privateKey: KeyObject; publicKey: KeyObject },
  expectedToken: string,
  keyName: string,
  keyType = 'ecdsa-p256',
): VaultFetch {
  const publicPem = keyPair.publicKey
    .export({ format: 'pem', type: 'spki' })
    .toString();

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
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            type: keyType,
            latest_version: 1,
            keys: {
              '1': { public_key: publicPem },
            },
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
      expect(body.key_version).toBe(1);
      expect(body.marshaling_algorithm).toBe('asn1');
      const signer = createSign('SHA256');
      signer.update(Buffer.from(body.input, 'base64'));
      signer.end();
      const der = signer.sign(keyPair.privateKey);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            signature: `vault:v1:${der.toString('base64')}`,
            key_version: 1,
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
  const client = new FakeKmsClient(keyPair) as unknown as KMSClient;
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
    keyPair,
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

  it('accepts a legacy kid-less token signed by the same key during BE-0393 transition', async () => {
    const { verifier, privateKey } = await build();
    const legacyToken = await signToken(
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

    const [headerB64] = legacyToken.split('.');
    const header = JSON.parse(
      Buffer.from(headerB64, 'base64url').toString('utf8'),
    ) as Record<string, unknown>;
    expect(header.kid).toBeUndefined();

    const verified = await verifier.verify(legacyToken);
    expect(verified.subject).toEqual(SUBJECT);
    expect(verified.sessionId).toBe(SESSION_ID);
  });

  it('rejects a token carrying a mismatched kid even if signed by the same private key', async () => {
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
      '0123456789abcdef0123456789abcdef0123456789A',
    );

    await expect(verifier.verify(wrongKidToken)).rejects.toBeInstanceOf(
      TokenVerificationErrorException,
    );
  });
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
      p384,
      secretToken,
      'wrong-curve-key',
      'ecdsa-p384',
    );
    await expect(
      fetchVaultTransitPublicKeys(vaultOpts, wrongTypeFetch),
    ).rejects.toThrow('JWT signing requires an EC P-256 key');

    const badAuthFetch = createFakeVaultFetch(
      p384,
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
  });
});
