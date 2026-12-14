/**
 * Shape only, from the FEAT-05/FEAT-06 dev packs' `Bucket`/`BalanceView`/
 * `Freshness` schemas. `bucketId`/`expired` on `BucketDto` and
 * `asOf`/`unexpiredTotal`/`freshness` on `BalanceViewResponseDto` are
 * FEAT-06's additions on top of FEAT-05's original shape.
 */
export class FreshnessDto {
  asOfBlock: number;
  lagBlocks: number;
  lagSeconds: number | null;
}

export class BucketDto {
  bucketId: string;
  amount: string;
  receivedAt: string;
  expiresAt: string;
  expired: boolean;
}

export class BalanceViewResponseDto {
  pointTypeId: string;
  holderKind: 'MERCHANT' | 'CUSTOMER';
  holderId: string;
  decimals: number;
  asOf: string;
  available: string;
  reserved: string;
  unexpiredTotal: string;
  buckets: BucketDto[];
  freshness: FreshnessDto;
}
