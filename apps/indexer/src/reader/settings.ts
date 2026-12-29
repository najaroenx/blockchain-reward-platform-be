import { z } from 'zod';
import { contractAbis } from '../decode/decode';

export const INDEXER_SETTINGS = Symbol('INDEXER_SETTINGS');
export const address = z
  .string()
  .regex(/^0x[0-9a-f]{40}$/i)
  .toLowerCase();
export const hash = z
  .string()
  .regex(/^0x[0-9a-f]{64}$/i)
  .toLowerCase();

const schema = z
  .object({
    DATABASE_URL: z.url({ protocol: /^postgres(?:ql)?$/ }),
    RPC_URL: z.url({ protocol: /^https?$/ }),
    CHAIN_ID: z.coerce.number().int().positive(),
    INDEXER_CONTRACT_ADDRESS: address,
    INDEXER_CONTRACT_ABI: z.enum(contractAbis).optional(),
    INDEXER_MARKETPLACE_COUPON_ADDRESS: address.optional(),
    MARKETPLACE_CONTRACT_ADDRESS: address.optional(),
    MARKETPLACE_CONTRACT_ABI: z
      .enum(['Marketplace', 'MarketplaceUpgradeable'])
      .optional(),
    COUPON_CONTRACT_ADDRESS: address.optional(),
    THB_CONTRACT_ADDRESS: address.optional(),
    APP_ENV: z.string().optional(),
    INDEXER_POINT_TYPES_ENABLED: z.enum(['true', 'false']).default('false'),
    POINT_FACTORY_ADDRESS: address.optional(),
    POINT_CHAIN_ID: z.coerce.number().int().positive().optional(),
    POINT_RPC_URL: z.string().optional(),
    INDEXER_THB_MINT_ENABLED: z.enum(['true', 'false']).default('false'),
    INDEXER_START_BLOCK: z.coerce.number().int().positive(),
    INDEXER_START_BLOCK_HASH: hash,
    INDEXER_BATCH_SIZE: z.coerce.number().int().min(1).max(25).default(5),
    INDEXER_LEASE_SECONDS: z.coerce.number().int().min(5).max(300).default(30),
    INDEXER_POLL_MS: z.coerce
      .number()
      .int()
      .min(100)
      .max(60_000)
      .default(1_000),
  })
  .refine(
    (s) =>
      s.INDEXER_POINT_TYPES_ENABLED === 'false' ||
      (s.APP_ENV !== 'production' &&
        [1337, 31337].includes(s.CHAIN_ID) &&
        s.POINT_CHAIN_ID === s.CHAIN_ID &&
        s.POINT_RPC_URL === s.RPC_URL &&
        !!s.POINT_FACTORY_ADDRESS),
    {
      path: ['INDEXER_POINT_TYPES_ENABLED'],
      message:
        'Point projection requires the same local chain, RPC and a Factory address',
    },
  )
  .refine(
    ({ INDEXER_MARKETPLACE_COUPON_ADDRESS, INDEXER_CONTRACT_ABI }) =>
      !INDEXER_MARKETPLACE_COUPON_ADDRESS ||
      INDEXER_CONTRACT_ABI === 'Marketplace' ||
      INDEXER_CONTRACT_ABI === 'MarketplaceUpgradeable',
    {
      path: ['INDEXER_MARKETPLACE_COUPON_ADDRESS'],
      message: 'Marketplace projection requires a Marketplace ABI',
    },
  )
  .refine(
    (s) =>
      s.INDEXER_THB_MINT_ENABLED === 'false' ||
      ([235, 1337, 31337].includes(s.CHAIN_ID) &&
        !!s.THB_CONTRACT_ADDRESS &&
        (s.INDEXER_CONTRACT_ABI === 'THB') ===
          (s.INDEXER_CONTRACT_ADDRESS === s.THB_CONTRACT_ADDRESS)),
    {
      path: ['INDEXER_THB_MINT_ENABLED'],
      message: 'Configure the sandbox THB address and chain ID',
    },
  );

export type IndexerSettings = z.infer<typeof schema>;

export function indexerSettings(env: NodeJS.ProcessEnv): IndexerSettings {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const fields = parsed.error.issues.map((issue) => issue.path.join('.'));
    throw new Error(`Invalid Indexer configuration: ${fields.join(', ')}`);
  }
  return parsed.data;
}
