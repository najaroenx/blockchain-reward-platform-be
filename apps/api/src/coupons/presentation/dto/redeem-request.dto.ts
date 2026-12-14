import { IsOptional, IsString, Matches, MaxLength } from 'class-validator';

/**
 * Shape only, from the FEAT-11 (Redeem Coupon) dev pack's `RedeemRequest`
 * schema — not wired to a real use-case yet (see
 * redeem-coupon.controller.ts).
 */
export class RedeemRequestDto {
  @Matches(/^[0-9A-HJ-NP-TV-Z]{4}-[0-9A-HJ-NP-TV-Z]{4}-[0-9A-HJ-NP-TV-Z]{4}$/)
  couponCode: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  redeemedAtMerchantId?: string | null;
}
