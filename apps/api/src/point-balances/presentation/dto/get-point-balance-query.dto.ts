import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsISO8601,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';

/**
 * Shape only, from the FEAT-05/FEAT-06 dev packs' `getPointBalance` query
 * params — not wired to a real use-case yet (see
 * point-balances.controller.ts). `asOf`/`includeExpired` are FEAT-06's
 * additions on top of FEAT-05's original three required params.
 */
export class GetPointBalanceQueryDto {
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
  @Type(() => Boolean)
  @IsBoolean()
  includeExpired?: boolean;
}
