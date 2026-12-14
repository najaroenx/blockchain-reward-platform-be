import { Type } from 'class-transformer';
import {
  IsIn,
  IsISO8601,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

/**
 * Shape only, from the FEAT-06 dev pack's `getExpiryForecast` query
 * params — not wired to a real use-case yet (see
 * point-balances.controller.ts).
 */
export class GetExpiryForecastQueryDto {
  @IsString()
  @MaxLength(64)
  pointTypeId: string;

  @IsIn(['MERCHANT', 'CUSTOMER'])
  holderKind: 'MERCHANT' | 'CUSTOMER';

  @IsString()
  @MaxLength(64)
  holderId: string;

  @IsOptional()
  @IsISO8601()
  asOf?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(730)
  horizonDays?: number = 90;
}
