export interface PaymentInstructions {
  readonly reference: string;
  readonly url: string;
  readonly expiresAt: Date;
}

export abstract class DepositPayments {
  abstract readonly provider: string;

  /** A PSP must reuse the checkout for the same reference and reject a different amount. */
  abstract prepare(
    reference: string,
    amountSatang: string,
  ): Promise<PaymentInstructions>;
}
