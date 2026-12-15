import { Interface } from 'ethers';
import { PoolClient } from 'pg';
import { z } from 'zod';
import { contractInterfaces } from '../decode/decode';
import { ChainChanged, ChainReader } from '../reader/chain-reader';
import { assertIndexerLease, indexerTransaction } from '../reader/lease';
import { address, IndexerSettings } from '../reader/settings';

type MarketplaceAbi = 'Marketplace' | 'MarketplaceUpgradeable';

const listingEvents = [
  'CouponListed',
  'CouponSold',
  'CouponDelisted',
  'PriceUpdated',
];
const listingIdSchema = z.string().regex(/^(0|[1-9][0-9]{0,77})$/);
const uint = z.bigint().nonnegative();
const listingData = z.tuple([
  address,
  uint,
  uint,
  uint,
  address,
  z.boolean(),
  uint,
]);

interface CatalogRange {
  from_block: string;
  to_block: string;
  block_hash: string;
  first_batch: boolean;
}

export async function projectMarketplaceCatalog(
  client: PoolClient,
  owner: string,
  chain: ChainReader,
  settings: IndexerSettings,
  marketplaceAbi: MarketplaceAbi,
  couponAddress: string,
  signal: AbortSignal,
): Promise<void> {
  const chainId = settings.CHAIN_ID;
  const marketplace = settings.INDEXER_CONTRACT_ADDRESS;
  const {
    rows: [range],
  } = await client.query<CatalogRange>(
    `SELECT progress.from_block::text, b.block_number::text AS to_block, b.block_hash,
            checkpoint.indexed_block IS NULL AS first_batch
       FROM indexer_cursor cursor
       LEFT JOIN marketplace_projection_checkpoint checkpoint
         ON checkpoint.chain_id = $1 AND checkpoint.marketplace_address = $2
       CROSS JOIN LATERAL (
         SELECT coalesce(checkpoint.indexed_block + 1, $3::bigint) AS from_block,
                cursor.last_block - f_finality_depth(now()) AS eligible_block
       ) progress
       JOIN raw_block b
         ON b.block_number = least(progress.from_block + $4::integer - 1, progress.eligible_block)
        AND b.orphaned_at IS NULL
      WHERE cursor.id = 'main' AND progress.eligible_block >= progress.from_block`,
    [
      chainId,
      marketplace,
      settings.INDEXER_START_BLOCK,
      settings.INDEXER_BATCH_SIZE,
    ],
  );
  if (!range) return;

  const abi = contractInterfaces[marketplaceAbi];
  const topicHashes = listingEvents.map((name) => {
    const event = abi.getEvent(name);
    if (!event) throw new Error(`Marketplace ABI is missing ${name}`);
    return event.topicHash;
  });
  const { rows: changes } = await client.query<{
    listing_id: string | null;
    decode_status: string;
  }>(
    `SELECT DISTINCT args->>'listingId' AS listing_id, decode_status
       FROM chain_event
      WHERE address = $1 AND block_number BETWEEN $2 AND $3
        AND orphaned_at IS NULL AND topic0 = ANY($4::text[])`,
    [marketplace, range.from_block, range.to_block, topicHashes],
  );
  const listingIds = changes.map((change) => {
    if (change.decode_status !== 'DECODED') {
      throw new Error('Could not decode a Marketplace listing event');
    }
    return listingIdSchema.parse(change.listing_id);
  });

  const listings = await readListingsAtBlock(
    chain,
    abi,
    marketplace,
    couponAddress,
    range,
    listingIds,
    signal,
  );
  if (
    (await chain.block(Number(range.to_block), signal)).hash !==
    range.block_hash
  ) {
    throw new ChainChanged(
      'Chain changed while reading the Marketplace catalog',
    );
  }

  // Advance the catalog checkpoint only after all contract reads and writes succeed.
  await indexerTransaction(client, owner, async () => {
    if (listings.length) {
      await client.query(
        `INSERT INTO marketplace_listing_projection
           (chain_id, marketplace_address, listing_id, seller, type_id, amount,
            price_per_unit, payment_token, active, listed_at, coupon_expires_at)
         SELECT $1, $2, listing_id, seller, type_id, amount, price_per_unit,
                payment_token, active, listed_at, coupon_expires_at
           FROM jsonb_to_recordset($3::jsonb) AS listing(
             listing_id text, seller text, type_id text, amount text, price_per_unit text,
             payment_token text, active boolean, listed_at bigint, coupon_expires_at numeric
           )
         ON CONFLICT (chain_id, marketplace_address, listing_id) DO UPDATE
           SET seller = excluded.seller, type_id = excluded.type_id, amount = excluded.amount,
               price_per_unit = excluded.price_per_unit, payment_token = excluded.payment_token,
               active = excluded.active, listed_at = excluded.listed_at,
               coupon_expires_at = excluded.coupon_expires_at`,
        [chainId, marketplace, JSON.stringify(listings)],
      );
    }
    await client.query(
      `INSERT INTO marketplace_projection_checkpoint (chain_id, marketplace_address, indexed_block)
       VALUES ($1, $2, $3)
       ON CONFLICT (chain_id, marketplace_address) DO UPDATE
         SET indexed_block = excluded.indexed_block`,
      [chainId, marketplace, range.to_block],
    );
    await assertIndexerLease(client, owner);
  });
}

async function readListingsAtBlock(
  chain: ChainReader,
  abi: Interface,
  marketplace: string,
  coupon: string,
  range: CatalogRange,
  ids: readonly string[],
  signal: AbortSignal,
) {
  const read = async (
    to: string,
    contract: Interface,
    method: string,
    args: readonly string[] = [],
  ) => {
    const data = contract.encodeFunctionData(method, args);
    const encoded = await chain.callAt(to, data, range.block_hash, signal);
    return contract.decodeFunctionResult(method, encoded);
  };

  if (range.first_batch || ids.length) {
    const [linkedCoupon] = await read(marketplace, abi, 'couponContract');
    if (address.parse(linkedCoupon) !== coupon) {
      throw new ChainChanged(
        'Marketplace does not link to the configured Coupon',
      );
    }
  }

  const expiries = new Map<string, Promise<string>>();
  const getExpiry = (typeId: string) => {
    const cached = expiries.get(typeId);
    if (cached) return cached;
    const expiry = read(coupon, contractInterfaces.Coupon, 'getCouponData', [
      typeId,
    ]).then((result) => uint.parse(result.expireDate).toString());
    expiries.set(typeId, expiry);
    return expiry;
  };

  const readListing = async (listingId: string) => {
    const result = await read(marketplace, abi, 'getListing', [listingId]);
    const [seller, typeId, amount, price, paymentToken, active, listedAt] =
      listingData.parse(Array.from(result));
    return {
      listing_id: listingId,
      seller,
      type_id: typeId.toString(),
      amount: amount.toString(),
      price_per_unit: price.toString(),
      payment_token: paymentToken,
      active,
      listed_at: listedAt.toString(),
      coupon_expires_at: await getExpiry(typeId.toString()),
    };
  };

  const listings: Awaited<ReturnType<typeof readListing>>[] = [];
  const concurrency = 8;
  for (let offset = 0; offset < ids.length; offset += concurrency) {
    listings.push(
      ...(await Promise.all(
        ids.slice(offset, offset + concurrency).map(readListing),
      )),
    );
  }
  return listings;
}
