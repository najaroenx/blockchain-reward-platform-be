/** Shape only, from the FEAT-07 dev pack's `CouponTypeChain`/`CouponType` schemas. */
export class CouponTypeChainDto {
  contractAddress: string;
  chainTypeId: string;
}

export class CouponTypeResponseDto {
  couponTypeId: string;
  name: string;
  faceValue: string;
  totalSupply: number;
  issuedCount: number;
  remainingSupply: number;
  status: string;
  expiresAt: string;
  chain: CouponTypeChainDto | null;
}
