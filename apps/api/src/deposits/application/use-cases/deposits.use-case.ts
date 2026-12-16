import { createHash } from 'node:crypto';
import { VerifiedToken } from '../../../auth/application/ports/token-verifier.port';
import { depositScope } from '../../domain/deposit';
import {
  DepositError,
  paymentUnavailable,
  unauthenticatedDeposit,
} from '../deposit.error';
import {
  DepositPayments,
  PaymentInstructions,
} from '../ports/deposit-payments.port';
import { DepositRepository, DepositRequest } from '../ports/deposit.repository';

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export class DepositsUseCase {
  constructor(
    private readonly repository: DepositRepository,
    private readonly payments: DepositPayments | null,
    private readonly limits: { min: bigint; max: bigint },
  ) {}

  async create(
    identity: VerifiedToken,
    idempotencyKey: string,
    amountSatang: string,
  ) {
    if (identity.subject.kind !== 'MERCHANT_ADMIN')
      throw unauthenticatedDeposit();
    const request: DepositRequest = {
      identity,
      idempotencyKey,
      amountSatang,
      fingerprint: '0x' + sha256(JSON.stringify({ amountSatang })),
    };
    const { merchantId, saved } = await this.repository.lookup(request);
    if (saved) return { body: saved, replayed: true };

    const amount = BigInt(amountSatang);
    if (amount < this.limits.min || amount > this.limits.max) {
      throw new DepositError(
        'VALIDATION_FAILED',
        `Amount must be between ${this.limits.min} and ${this.limits.max} satang.`,
      );
    }
    const payments = this.payments;
    if (!payments) throw paymentUnavailable();

    const reference = sha256(
      JSON.stringify([depositScope(merchantId), idempotencyKey]),
    );
    return this.repository.create({
      ...request,
      merchantId,
      depositId: `dep_${reference}`,
      provider: payments.provider,
      preparePayment: () =>
        this.preparePayment(payments, reference, amountSatang),
    });
  }

  async get(identity: VerifiedToken, depositId: string) {
    if (identity.subject.kind !== 'MERCHANT_ADMIN')
      throw unauthenticatedDeposit();
    const deposit = await this.repository.find(identity, depositId);
    if (!deposit)
      throw new DepositError('DEPOSIT_NOT_FOUND', 'Deposit was not found.');
    return deposit;
  }

  private async preparePayment(
    payments: DepositPayments,
    reference: string,
    amountSatang: string,
  ): Promise<PaymentInstructions> {
    try {
      const checkout = await payments.prepare(reference, amountSatang);
      if (
        !checkout.reference.trim() ||
        !(checkout.expiresAt.getTime() > Date.now())
      ) {
        throw paymentUnavailable();
      }
      if (checkout.status === 'CONFIRMED') {
        if (checkout.amountSatang !== amountSatang) throw paymentUnavailable();
        return checkout;
      }
      const url = new URL(checkout.url);
      if (url.protocol !== 'https:' || url.username || url.password) {
        throw paymentUnavailable();
      }
      return checkout;
    } catch (error) {
      if (error instanceof DepositError) throw error;
      throw paymentUnavailable();
    }
  }
}
