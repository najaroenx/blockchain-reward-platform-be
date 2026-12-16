import {
  DepositPayments,
  mockDepositProvider,
  PaymentInstructions,
} from '../application/ports/deposit-payments.port';

export class MockDepositPayments extends DepositPayments {
  readonly provider = mockDepositProvider;

  async prepare(
    reference: string,
    amountSatang: string,
  ): Promise<PaymentInstructions> {
    return {
      reference,
      status: 'CONFIRMED',
      amountSatang,
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    };
  }
}
