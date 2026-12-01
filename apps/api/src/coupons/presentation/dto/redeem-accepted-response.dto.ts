/** Shape only, from the FEAT-11 dev pack's `RedeemAccepted` schema. */
export class RedeemAcceptedResponseDto {
  operationId: string;
  status: string;
  couponCodeId: string;
  settlement: {
    amount: string;
    currency: string;
    decimals: number;
  };
}
