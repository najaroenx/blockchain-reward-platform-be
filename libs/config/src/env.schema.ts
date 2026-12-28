import { isIP } from 'node:net';
import { z } from 'zod';

export const FORBIDDEN_FOR_API = ['KMS_KEY_ARN', 'KMS_REGION'] as const;
export const DEFAULT_LOGIN_IP_LIMIT = 20;
export const DEFAULT_LOGIN_IP_WINDOW_SECONDS = 60;
export const DEFAULT_AUTH_ACCESS_TOKEN_TTL_SECONDS = 86_400;

const Environment = z.enum(['development', 'test', 'production']);
const satangLimit = z
  .string()
  .regex(/^[1-9][0-9]{0,18}$/)
  .pipe(
    z
      .string()
      .transform((value) => BigInt(value))
      .refine((value) => value <= (1n << 63n) - 1n),
  );

const databaseUrlIsPostgres = (value: string) =>
  value.startsWith('postgres://') || value.startsWith('postgresql://');

function isProxyAddress(value: string): boolean {
  const [address, prefix, extra] = value.split('/');
  const version = isIP(address);
  if (version === 0 || extra !== undefined) return false;
  if (prefix === undefined) return true;

  const maxPrefix = version === 4 ? 32 : 128;
  return (
    /^\d+$/.test(prefix) && Number(prefix) > 0 && Number(prefix) <= maxPrefix
  );
}

const PUBLIC_KEY_PEM_BLOCK_PATTERN =
  /-----BEGIN PUBLIC KEY-----[\s\S]*?-----END PUBLIC KEY-----/g;

export function extractPublicKeyPemBlocks(raw: string): string[] | null {
  const matches = raw.match(PUBLIC_KEY_PEM_BLOCK_PATTERN);
  if (!matches || matches.length === 0) {
    return null;
  }
  const remainder = raw
    .replace(PUBLIC_KEY_PEM_BLOCK_PATTERN, '')
    .replace(/[\s,;|]+/g, '');
  if (remainder.length > 0) {
    return null;
  }
  return matches;
}

const vaultVerifyingVersionsSchema = z
  .string()
  .trim()
  .min(1)
  .refine(
    (value) =>
      value.split(',').every((part) => {
        const trimmed = part.trim();
        return (
          /^[1-9][0-9]*$/.test(trimmed) && Number.isSafeInteger(Number(trimmed))
        );
      }),
    'AUTH_VAULT_VERIFYING_VERSIONS must be comma-separated positive integers',
  )
  .transform((value) =>
    Array.from(new Set(value.split(',').map((part) => Number(part.trim())))),
  );

const verifyingKeyIdsSchema = z
  .string()
  .trim()
  .min(1)
  .refine(
    (value) => value.split(',').every((part) => part.trim().length > 0),
    'AUTH_VERIFYING_KEY_IDS must be comma-separated non-empty key IDs',
  )
  .transform((value) =>
    Array.from(new Set(value.split(',').map((part) => part.trim()))),
  );

export const ApiEnvSchema = z
  .object({
    DATABASE_URL: z
      .string()
      .refine(
        databaseUrlIsPostgres,
        'DATABASE_URL must be a postgres:// or postgresql:// URL',
      ),
    LOG_LEVEL: z
      .enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal'])
      .default('info'),
    APP_ENV: Environment.default('development'),
    POINT_TYPE_ADMISSION_ENABLED: z.enum(['true', 'false']).default('false'),
    DEPOSIT_MIN_SATANG: satangLimit.prefault('2000'),
    DEPOSIT_MAX_SATANG: satangLimit.prefault('5000000'),
    DEPOSIT_CHECKOUT_RATE_LIMIT: z.coerce
      .number()
      .int()
      .min(1)
      .max(2_147_483_647)
      .default(20),
    DEPOSIT_CHECKOUT_RATE_WINDOW_SECONDS: z.coerce
      .number()
      .int()
      .min(1)
      .max(2_147_483_647)
      .default(60),
    HOST: z.string().default('127.0.0.1'),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    OPERATIONS_READ_ENABLED: z.enum(['true', 'false']).default('true'),
    TRUSTED_PROXY_ADDRESSES: z
      .string()
      .trim()
      .default('')
      .transform((value) =>
        value === '' ? [] : value.split(',').map((address) => address.trim()),
      )
      .refine(
        (addresses) => addresses.every(isProxyAddress),
        'Expected comma-separated proxy IP addresses or CIDR ranges',
      ),
    LOGIN_IP_LIMIT: z.coerce
      .number()
      .int()
      .positive()
      .default(DEFAULT_LOGIN_IP_LIMIT),
    LOGIN_IP_WINDOW_SECONDS: z.coerce
      .number()
      .int()
      .positive()
      .default(DEFAULT_LOGIN_IP_WINDOW_SECONDS),
    AUTH_ACCESS_TOKEN_TTL_SECONDS: z.coerce
      .number()
      .int()
      .positive()
      .default(DEFAULT_AUTH_ACCESS_TOKEN_TTL_SECONDS),
    MERCHANT_WALLET_KMS_REGION: z.string().trim().min(1).optional(),
    MERCHANT_SIGNUP_IP_LIMIT: z.coerce.number().int().positive().default(30),
    // Auth JWT signing: deliberately named apart from the worker's
    // KMS_KEY_ARN/KMS_REGION (transaction signing), which FORBIDDEN_FOR_API
    // below keeps out of this role entirely. A different KMS key/purpose.
    AUTH_SIGNING_KEY_ID: z.string().optional(),
    AUTH_SIGNING_KMS_REGION: z.string().optional(),
    AUTH_VERIFYING_KEY_IDS: verifyingKeyIdsSchema.optional(),
    AUTH_SIGNING_PRIVATE_KEY_PEM: z.string().optional(),
    AUTH_VERIFYING_PUBLIC_KEYS_PEM: z.string().optional(),
    AUTH_VAULT_ADDR: z.string().url().optional(),
    AUTH_VAULT_TOKEN: z.string().trim().min(1).optional(),
    AUTH_VAULT_TRANSIT_KEY: z.string().trim().min(1).optional(),
    AUTH_VAULT_SIGNING_VERSION: z.coerce
      .number()
      .int()
      .positive()
      .max(Number.MAX_SAFE_INTEGER)
      .optional(),
    AUTH_VAULT_VERIFYING_VERSIONS: vaultVerifyingVersionsSchema.optional(),
    AUTH_JWT_ISSUER: z.string().trim().min(1).optional(),
    AUTH_JWT_AUDIENCE: z.string().trim().min(1).optional(),
    COUPON_REDEEM_ENABLED: z.enum(['true', 'false']).default('false'),
    COUPON_REDEEM_RATE_LIMIT: z.coerce
      .number()
      .int()
      .min(1)
      .max(2_147_483_647)
      .default(20),
    COUPON_REDEEM_RATE_WINDOW_SECONDS: z.coerce
      .number()
      .int()
      .min(1)
      .max(2_147_483_647)
      .default(60),
    COUPON_REDEEM_CHAIN_ID: z
      .string()
      .regex(/^[1-9][0-9]{0,77}$/)
      .pipe(z.string().refine((value) => BigInt(value) < 1n << 256n))
      .optional(),
    COUPON_REDEEM_CONTRACT_ADDRESS: z
      .string()
      .regex(/^0x[0-9a-fA-F]{40}$/)
      .refine((value) => value !== '0x' + '0'.repeat(40))
      .optional(),
  })
  .superRefine((value, ctx) => {
    if (Boolean(value.AUTH_JWT_ISSUER) !== Boolean(value.AUTH_JWT_AUDIENCE)) {
      ctx.addIssue({
        code: 'custom',
        message: 'AUTH_JWT_ISSUER and AUTH_JWT_AUDIENCE must be set together',
      });
    }
    if (
      value.COUPON_REDEEM_ENABLED === 'true' &&
      (!value.COUPON_REDEEM_CHAIN_ID ||
        !value.COUPON_REDEEM_CONTRACT_ADDRESS ||
        !value.AUTH_JWT_ISSUER ||
        !value.AUTH_JWT_AUDIENCE)
    ) {
      ctx.addIssue({
        code: 'custom',
        message:
          'Coupon redemption requires its chain ID, contract address, JWT issuer and JWT audience',
      });
    }
    for (const key of FORBIDDEN_FOR_API) {
      if (process.env[key] !== undefined) {
        ctx.addIssue({
          code: 'custom',
          message: `${key} must not be set for the api role (that is the worker's transaction-signing key)`,
        });
      }
    }

    if (value.DEPOSIT_MIN_SATANG > value.DEPOSIT_MAX_SATANG) {
      ctx.addIssue({
        code: 'custom',
        message: 'DEPOSIT_MIN_SATANG must not exceed DEPOSIT_MAX_SATANG',
      });
    }
    const vaultFields = [
      value.AUTH_VAULT_ADDR,
      value.AUTH_VAULT_TOKEN,
      value.AUTH_VAULT_TRANSIT_KEY,
    ];
    const hasAnyVault = vaultFields.some(Boolean);
    const hasAllVault = vaultFields.every(Boolean);
    if (hasAnyVault && !hasAllVault) {
      ctx.addIssue({
        code: 'custom',
        message:
          'AUTH_VAULT_ADDR, AUTH_VAULT_TOKEN, and AUTH_VAULT_TRANSIT_KEY must be set together',
      });
    }

    const hasAnyKms = Boolean(
      value.AUTH_SIGNING_KEY_ID || value.AUTH_SIGNING_KMS_REGION,
    );
    const hasAllKms = Boolean(
      value.AUTH_SIGNING_KEY_ID && value.AUTH_SIGNING_KMS_REGION,
    );
    if (hasAnyKms && !hasAllKms) {
      ctx.addIssue({
        code: 'custom',
        message:
          'AUTH_SIGNING_KEY_ID and AUTH_SIGNING_KMS_REGION must be set together',
      });
    }
    if (hasAnyVault && hasAnyKms) {
      ctx.addIssue({
        code: 'custom',
        message:
          'Vault Transit and AWS KMS auth signing cannot be configured together',
      });
    }
    if (value.AUTH_VAULT_SIGNING_VERSION !== undefined && !hasAllVault) {
      ctx.addIssue({
        code: 'custom',
        message:
          'AUTH_VAULT_SIGNING_VERSION requires Vault Transit auth signing configuration',
      });
    }
    if (value.AUTH_VAULT_VERIFYING_VERSIONS !== undefined && !hasAllVault) {
      ctx.addIssue({
        code: 'custom',
        message:
          'AUTH_VAULT_VERIFYING_VERSIONS requires Vault Transit auth signing configuration',
      });
    }
    if (value.AUTH_VERIFYING_KEY_IDS !== undefined && !hasAllKms) {
      ctx.addIssue({
        code: 'custom',
        message:
          'AUTH_VERIFYING_KEY_IDS requires AUTH_SIGNING_KEY_ID and AUTH_SIGNING_KMS_REGION',
      });
    }

    if (value.APP_ENV === 'production') {
      if (!value.AUTH_JWT_ISSUER || !value.AUTH_JWT_AUDIENCE) {
        ctx.addIssue({
          code: 'custom',
          message:
            'AUTH_JWT_ISSUER and AUTH_JWT_AUDIENCE are required in production',
        });
      }
      if (value.AUTH_SIGNING_PRIVATE_KEY_PEM) {
        ctx.addIssue({
          code: 'custom',
          message: 'AUTH_SIGNING_PRIVATE_KEY_PEM must not be set in production',
        });
      }
      if (value.AUTH_VERIFYING_PUBLIC_KEYS_PEM !== undefined) {
        ctx.addIssue({
          code: 'custom',
          message:
            'AUTH_VERIFYING_PUBLIC_KEYS_PEM must not be set in production',
        });
      }
      if (!hasAllVault && !hasAllKms && !hasAnyVault && !hasAnyKms) {
        ctx.addIssue({
          code: 'custom',
          message:
            'Either Vault Transit or AWS KMS auth signing configuration is required in production',
        });
      }
    } else {
      if (!value.AUTH_SIGNING_PRIVATE_KEY_PEM && !hasAllVault) {
        if (!hasAnyVault) {
          ctx.addIssue({
            code: 'custom',
            message:
              'AUTH_SIGNING_PRIVATE_KEY_PEM or Vault Transit is required outside production',
          });
        }
      }
      if (value.AUTH_VERIFYING_PUBLIC_KEYS_PEM !== undefined) {
        if (!value.AUTH_SIGNING_PRIVATE_KEY_PEM) {
          ctx.addIssue({
            code: 'custom',
            message:
              'AUTH_VERIFYING_PUBLIC_KEYS_PEM requires AUTH_SIGNING_PRIVATE_KEY_PEM',
          });
        } else if (
          !extractPublicKeyPemBlocks(value.AUTH_VERIFYING_PUBLIC_KEYS_PEM)
        ) {
          ctx.addIssue({
            code: 'custom',
            message:
              'AUTH_VERIFYING_PUBLIC_KEYS_PEM must contain one or more PEM PUBLIC KEY blocks',
          });
        }
      }
    }
  });

export type ApiEnv = z.infer<typeof ApiEnvSchema>;
