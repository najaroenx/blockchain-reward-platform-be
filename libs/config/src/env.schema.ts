import { z } from 'zod';

export const FORBIDDEN_FOR_API = ['KMS_KEY_ARN', 'KMS_REGION'] as const;

const Environment = z.enum(['development', 'test', 'production']);

const databaseUrlIsPostgres = (value: string) =>
  value.startsWith('postgres://') || value.startsWith('postgresql://');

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
    HOST: z.string().default('127.0.0.1'),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  })
  .superRefine((value, ctx) => {
    for (const key of FORBIDDEN_FOR_API) {
      if (process.env[key] !== undefined) {
        ctx.addIssue({
          code: 'custom',
          message: `${key} must not be set for the api role (that is the worker's transaction-signing key)`,
        });
      }
    }
  });

export type ApiEnv = z.infer<typeof ApiEnvSchema>;
