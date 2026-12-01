/** Shape only, from the FEAT-07 dev pack's `CouponTypeAccepted` schema. */
export class CouponTypeAcceptedResponseDto {
  couponTypeId: string;
  name: string;
  faceValue: string;
  totalSupply: number;
  status: string;
  expiresAt: string;
  operationId: string;
}
