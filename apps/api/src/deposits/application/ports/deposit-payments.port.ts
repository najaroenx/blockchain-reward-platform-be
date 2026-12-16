export const mockDepositProvider = 'mock';

export type PaymentInstructions = {
  readonly reference: string;
  readonly expiresAt: Date;
} & (
  | { readonly status: 'PENDING_PAYMENT'; readonly url: string }
  | { readonly status: 'CONFIRMED'; readonly amountSatang: string }
);

export abstract class DepositPayments {
  abstract readonly provider: string;

  /** A PSP must reuse the checkout for the same reference and reject a different amount. */
  abstract prepare(
    reference: string,
    amountSatang: string,
  ): Promise<PaymentInstructions>;
}
