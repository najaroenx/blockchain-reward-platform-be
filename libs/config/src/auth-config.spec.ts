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
});
