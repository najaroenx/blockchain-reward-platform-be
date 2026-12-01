import { IsNumberString, Matches } from 'class-validator';

/**
 * Shape only, from the FEAT-12 (THB Deposit & Mint) dev pack's
 * `CreateDepositRequest` schema — not wired to a real use-case yet (see
 * deposits.controller.ts). `amountSatang` is a decimal string (1/100
 * baht, like every other amount on the wire — RFD 14), min 2000 (20
 * baht), max 5000000 (50000 baht); the range itself is left for the
 * application layer, not expressible as a plain string pattern here.
 */
export class CreateDepositRequestDto {
  @IsNumberString()
  @Matches(/^[1-9]\d*$/)
  amountSatang: string;
}
