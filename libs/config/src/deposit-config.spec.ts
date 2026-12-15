import { ApiEnvSchema } from './env.schema';

const base = {
  DATABASE_URL: 'postgresql://localhost/test',
  APP_ENV: 'test',
  AUTH_SIGNING_PRIVATE_KEY_PEM: 'fixture',
};

describe('deposit configuration', () => {
  it('defaults to the provisional bounds and disables mock checkout', () => {
    expect(ApiEnvSchema.parse(base)).toMatchObject({
      DEPOSIT_MIN_SATANG: 2000n,
      DEPOSIT_MAX_SATANG: 5000000n,
      MOCK_DEPOSIT_PSP_ENABLED: 'false',
    });
  });

  it.each([
    { DEPOSIT_MIN_SATANG: 'invalid' },
    { DEPOSIT_MAX_SATANG: '9223372036854775808' },
    { DEPOSIT_MIN_SATANG: '3000', DEPOSIT_MAX_SATANG: '2000' },
    {
      APP_ENV: 'production',
      AUTH_SIGNING_KEY_ID: 'fixture-key',
      AUTH_SIGNING_KMS_REGION: 'fixture-region',
      MOCK_DEPOSIT_PSP_ENABLED: 'true',
    },
  ])('rejects invalid or unsafe deposit configuration %p', (settings) => {
    expect(ApiEnvSchema.safeParse({ ...base, ...settings }).success).toBe(
      false,
    );
  });
});
