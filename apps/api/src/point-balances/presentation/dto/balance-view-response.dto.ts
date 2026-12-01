/** Shape only, from the FEAT-05 dev pack's `Bucket`/`BalanceView` schemas. */
export class BucketDto {
  amount: string;
  receivedAt: string;
  expiresAt: string;
}

export class BalanceViewResponseDto {
  pointTypeId: string;
  holderKind: 'MERCHANT' | 'CUSTOMER';
  holderId: string;
  decimals: number;
  available: string;
  reserved: string;
  buckets: BucketDto[];
}
