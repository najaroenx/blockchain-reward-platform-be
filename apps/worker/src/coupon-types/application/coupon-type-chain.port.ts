export interface CouponTypeDefinition {
  readonly name: string;
  readonly startDate: bigint;
  readonly expireDate: bigint;
}

export interface CouponTypeChain {
  readonly ownerAddress: string;
  pendingNonce(): Promise<number>;
  signCreate(
    coupon: CouponTypeDefinition,
    nonce: number,
    keyRef: string,
  ): Promise<{ raw: Uint8Array; hash: string }>;
  broadcast(raw: Uint8Array, hash: string): Promise<void>;
}
