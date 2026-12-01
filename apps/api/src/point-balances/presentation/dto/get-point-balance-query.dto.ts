import { IsIn, IsString, MaxLength } from 'class-validator';

/**
 * Shape only, from the FEAT-05/FEAT-06 dev packs' `getPointBalance` query
 * params — not wired to a real use-case yet (see
 * point-balances.controller.ts).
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
}
