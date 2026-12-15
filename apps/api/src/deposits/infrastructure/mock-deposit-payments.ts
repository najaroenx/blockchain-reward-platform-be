import {
  DepositPayments,
  PaymentInstructions,
} from '../application/ports/deposit-payments.port';

export class MockDepositPayments extends DepositPayments {
  readonly provider = 'mock';

  async prepare(reference: string): Promise<PaymentInstructions> {
    return {
      reference,
      url: `https://payments.invalid/deposits/${reference}`,
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    };
  }
}
