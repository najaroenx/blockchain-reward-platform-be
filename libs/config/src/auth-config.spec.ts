import { generateKeyPairSync } from 'node:crypto';
import { ConfigService } from './config.service';
import {
  ApiEnvSchema,
  DEFAULT_AUTH_ACCESS_TOKEN_TTL_SECONDS,
} from './env.schema';

const databaseUrl = 'postgresql://localhost/test';
const binding = {
  AUTH_JWT_ISSUER: 'reward-platform',
  AUTH_JWT_AUDIENCE: 'reward-platform-api',
};
const vaultEnv = {
  AUTH_VAULT_ADDR: 'http://127.0.0.1:8200',
  AUTH_VAULT_TOKEN: 'vault-token',
  AUTH_VAULT_TRANSIT_KEY: 'auth-jwt',
};
const kmsEnv = {
  AUTH_SIGNING_KEY_ID: 'arn:aws:kms:ap-southeast-1:123456789012:key/abc',
  AUTH_SIGNING_KMS_REGION: 'ap-southeast-1',
};

describe('auth signing configuration', () => {
  it('keeps the 24-hour default access token TTL', () => {
    const parsed = ApiEnvSchema.parse({
      DATABASE_URL: databaseUrl,
      APP_ENV: 'test',
      AUTH_SIGNING_PRIVATE_KEY_PEM: 'pem-fixture',
    });
    expect(DEFAULT_AUTH_ACCESS_TOKEN_TTL_SECONDS).toBe(86_400);
    expect(parsed.AUTH_ACCESS_TOKEN_TTL_SECONDS).toBe(86_400);
  });

  it('accepts AWS KMS with issuer and audience in production', () => {
    const parsed = ApiEnvSchema.parse({
      DATABASE_URL: databaseUrl,
      APP_ENV: 'production',
      ...kmsEnv,
      ...binding,
    });
    const config = new ConfigService(parsed);
    expect(config.authVaultTransit).toBeUndefined();
    expect(config.authTokenBinding).toEqual({
      issuer: 'reward-platform',
      audience: 'reward-platform-api',
    });
  });

  it('accepts Vault Transit with issuer and audience in production', () => {
    const parsed = ApiEnvSchema.parse({
      DATABASE_URL: databaseUrl,
      APP_ENV: 'production',
      ...vaultEnv,
      ...binding,
    });
    const config = new ConfigService(parsed);
    expect(config.authVaultTransit).toEqual({
      addr: 'http://127.0.0.1:8200',
      token: 'vault-token',
      keyName: 'auth-jwt',
    });
  });

  it('accepts Vault Transit outside production without local PEM', () => {
    const parsed = ApiEnvSchema.parse({
      DATABASE_URL: databaseUrl,
      APP_ENV: 'test',
      ...vaultEnv,
    });
    expect(new ConfigService(parsed).authVaultTransit).toEqual({
      addr: 'http://127.0.0.1:8200',
      token: 'vault-token',
      keyName: 'auth-jwt',
    });
  });

  it('rejects production without AUTH_JWT_ISSUER and AUTH_JWT_AUDIENCE', () => {
    const result = ApiEnvSchema.safeParse({
      DATABASE_URL: databaseUrl,
      APP_ENV: 'production',
      ...vaultEnv,
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.map((i) => i.message)).toContain(
        'AUTH_JWT_ISSUER and AUTH_JWT_AUDIENCE are required in production',
      );
    }
  });

  it('rejects AUTH_SIGNING_PRIVATE_KEY_PEM in production', () => {
    const result = ApiEnvSchema.safeParse({
      DATABASE_URL: databaseUrl,
      APP_ENV: 'production',
      AUTH_SIGNING_PRIVATE_KEY_PEM: 'pem-fixture',
      ...vaultEnv,
      ...binding,
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.map((i) => i.message)).toContain(
        'AUTH_SIGNING_PRIVATE_KEY_PEM must not be set in production',
      );
    }
  });

  it('rejects production when neither Vault Transit nor AWS KMS is configured', () => {
    const result = ApiEnvSchema.safeParse({
      DATABASE_URL: databaseUrl,
      APP_ENV: 'production',
      ...binding,
    });
    expect(result.success).toBe(false);
  });

  it.each([
    { AUTH_VAULT_ADDR: 'http://127.0.0.1:8200' },
    { AUTH_VAULT_TOKEN: 'vault-token' },
    { AUTH_VAULT_TRANSIT_KEY: 'auth-jwt' },
    {
      AUTH_VAULT_ADDR: 'http://127.0.0.1:8200',
      AUTH_VAULT_TOKEN: 'vault-token',
    },
  ])('rejects partial Vault Transit configuration %p', (partialVault) => {
    const result = ApiEnvSchema.safeParse({
      DATABASE_URL: databaseUrl,
      APP_ENV: 'test',
      AUTH_SIGNING_PRIVATE_KEY_PEM: 'pem-fixture',
      ...partialVault,
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.map((i) => i.message)).toContain(
        'AUTH_VAULT_ADDR, AUTH_VAULT_TOKEN, and AUTH_VAULT_TRANSIT_KEY must be set together',
      );
    }
  });

  it('rejects configuring both Vault Transit and AWS KMS simultaneously', () => {
    const result = ApiEnvSchema.safeParse({
      DATABASE_URL: databaseUrl,
      APP_ENV: 'production',
      ...vaultEnv,
      ...kmsEnv,
      ...binding,
    });
    expect(result.success).toBe(false);
  });

  it('rejects non-production when neither PEM nor Vault Transit is set', () => {
    const result = ApiEnvSchema.safeParse({
      DATABASE_URL: databaseUrl,
      APP_ENV: 'development',
    });
    expect(result.success).toBe(false);
  });

  it('parses and deduplicates AUTH_VAULT_SIGNING_VERSION and AUTH_VAULT_VERIFYING_VERSIONS', () => {
    const parsed = ApiEnvSchema.parse({
      DATABASE_URL: databaseUrl,
      APP_ENV: 'production',
      ...vaultEnv,
      AUTH_VAULT_SIGNING_VERSION: '2',
      AUTH_VAULT_VERIFYING_VERSIONS: ' 1 , 2 , 1 ',
      ...binding,
    });
    const config = new ConfigService(parsed);
    expect(config.authVaultTransit).toEqual({
      addr: 'http://127.0.0.1:8200',
      token: 'vault-token',
      keyName: 'auth-jwt',
      signingVersion: 2,
      verifyingVersions: [1, 2],
    });
  });

  it.each([
    { AUTH_VAULT_SIGNING_VERSION: '0' },
    { AUTH_VAULT_SIGNING_VERSION: '-1' },
    { AUTH_VAULT_SIGNING_VERSION: 'abc' },
    { AUTH_VAULT_VERIFYING_VERSIONS: '' },
    { AUTH_VAULT_VERIFYING_VERSIONS: '0,1' },
    { AUTH_VAULT_VERIFYING_VERSIONS: '1,abc' },
    { AUTH_VAULT_VERIFYING_VERSIONS: '1,' },
  ])('rejects invalid Vault version setting %p', (invalidVersion) => {
    const result = ApiEnvSchema.safeParse({
      DATABASE_URL: databaseUrl,
      APP_ENV: 'production',
      ...vaultEnv,
      ...invalidVersion,
      ...binding,
    });
    expect(result.success).toBe(false);
  });

  it.each([
    { AUTH_VAULT_SIGNING_VERSION: '1' },
    { AUTH_VAULT_VERIFYING_VERSIONS: '1,2' },
  ])(
    'rejects Vault rotation variables when Vault Transit is not configured (%p)',
    (orphanVaultRotation) => {
      const result = ApiEnvSchema.safeParse({
        DATABASE_URL: databaseUrl,
        APP_ENV: 'production',
        ...kmsEnv,
        ...orphanVaultRotation,
        ...binding,
      });
      expect(result.success).toBe(false);
    },
  );

  it('parses AUTH_VERIFYING_KEY_IDS and deduplicates against AUTH_SIGNING_KEY_ID', () => {
    const parsed = ApiEnvSchema.parse({
      DATABASE_URL: databaseUrl,
      APP_ENV: 'production',
      ...kmsEnv,
      AUTH_VERIFYING_KEY_IDS: ` ${kmsEnv.AUTH_SIGNING_KEY_ID} , arn:aws:kms:ap-southeast-1:123456789012:key/old , arn:aws:kms:ap-southeast-1:123456789012:key/old `,
      ...binding,
    });
    const config = new ConfigService(parsed);
    expect(config.authVerifyingKeyIds).toEqual([
      'arn:aws:kms:ap-southeast-1:123456789012:key/old',
    ]);
  });

  it('rejects AUTH_VERIFYING_KEY_IDS when KMS signing is not configured or contains empty entries', () => {
    expect(
      ApiEnvSchema.safeParse({
        DATABASE_URL: databaseUrl,
        APP_ENV: 'production',
        ...vaultEnv,
        AUTH_VERIFYING_KEY_IDS: 'key-old',
        ...binding,
      }).success,
    ).toBe(false);

    expect(
      ApiEnvSchema.safeParse({
        DATABASE_URL: databaseUrl,
        APP_ENV: 'production',
        ...kmsEnv,
        AUTH_VERIFYING_KEY_IDS: 'key-old, ',
        ...binding,
      }).success,
    ).toBe(false);
  });

  it('extracts multiple PEM public keys from AUTH_VERIFYING_PUBLIC_KEYS_PEM outside production and forbids it in production', () => {
    const pubA = generateKeyPairSync('ec', { namedCurve: 'P-256' })
      .publicKey.export({ format: 'pem', type: 'spki' })
      .toString()
      .trim();
    const pubB = generateKeyPairSync('ec', { namedCurve: 'P-256' })
      .publicKey.export({ format: 'pem', type: 'spki' })
      .toString()
      .trim();

    const parsed = ApiEnvSchema.parse({
      DATABASE_URL: databaseUrl,
      APP_ENV: 'test',
      AUTH_SIGNING_PRIVATE_KEY_PEM: 'pem-fixture',
      AUTH_VERIFYING_PUBLIC_KEYS_PEM: `${pubA},\n\n${pubB}`,
    });
    expect(new ConfigService(parsed).authVerifyingPublicKeysPem).toEqual([
      pubA,
      pubB,
    ]);

    const inProd = ApiEnvSchema.safeParse({
      DATABASE_URL: databaseUrl,
      APP_ENV: 'production',
      AUTH_VERIFYING_PUBLIC_KEYS_PEM: pubA,
      ...vaultEnv,
      ...binding,
    });
    expect(inProd.success).toBe(false);
    if (!inProd.success) {
      expect(inProd.error.issues.map((i) => i.message)).toContain(
        'AUTH_VERIFYING_PUBLIC_KEYS_PEM must not be set in production',
      );
    }

    const malformed = ApiEnvSchema.safeParse({
      DATABASE_URL: databaseUrl,
      APP_ENV: 'test',
      AUTH_SIGNING_PRIVATE_KEY_PEM: 'pem-fixture',
      AUTH_VERIFYING_PUBLIC_KEYS_PEM: `${pubA}\nnot-a-pem-block`,
    });
    expect(malformed.success).toBe(false);
  });
});
