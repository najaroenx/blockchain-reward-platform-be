/** Shape only, from the FEAT-12 dev pack's `DepositCreated` schema. */
export class DepositCreatedResponseDto {
  depositId: string;
  amountSatang: string;
  amountBase: string;
  status: string;
  paymentUrl: string;
  expiresAt: string;
}
