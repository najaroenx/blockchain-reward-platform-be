import { CouponTypeResponseDto } from './coupon-type-response.dto';

/** Shape only, from the FEAT-07 dev pack's `listCouponTypes` 200 schema. */
export class ListCouponTypesResponseDto {
  couponTypes: CouponTypeResponseDto[];
}
