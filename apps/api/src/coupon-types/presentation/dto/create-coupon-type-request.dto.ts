import {
  IsInt,
  IsISO8601,
  IsNumberString,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

/**
 * Shape only, from the FEAT-07 (Coupon Type + Issue) dev pack's
 * `CreateCouponTypeRequest` schema — not wired to a real use-case yet
 * (see coupon-types.controller.ts).
 */
export class CreateCouponTypeRequestDto {
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  name: string;

  @IsNumberString()
  @MaxLength(78)
  faceValue: string;

  @IsInt()
  @Min(1)
  @Max(1000000)
  totalSupply: number;

  @IsISO8601()
  expiresAt: string;
}
