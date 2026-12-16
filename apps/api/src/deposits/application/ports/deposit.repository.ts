import { z } from 'zod';
import { VerifiedToken } from '../../../auth/application/ports/token-verifier.port';
import { DepositStatus } from '../../domain/deposit';
import { PaymentInstructions } from './deposit-payments.port';

const depositCreatedFields = {
  depositId: z.string(),
  amountSatang: z.string(),
  amountBase: z.string(),
  expiresAt: z.iso.datetime(),
};

export const depositCreatedSchema = z.discriminatedUnion('status', [
  z.strictObject({
    ...depositCreatedFields,
    status: z.literal('PENDING_PAYMENT'),
    paymentUrl: z.url(),
  }),
  z.strictObject({
    ...depositCreatedFields,
    status: z.literal('CONFIRMED'),
    paymentUrl: z.null(),
  }),
]);

export type DepositCreated = z.infer<typeof depositCreatedSchema>;

export interface DepositView {
  depositId: string;
  amountSatang: string;
  amountBase: string;
  status: DepositStatus;
  createdAt: string;
  confirmedAt: string | null;
  mintedAt: string | null;
  mint: {
    operationId: string;
    amountBase: string;
    txHash: string | null;
    mintedBlock: number | null;
  } | null;
  reversal: {
    amountBase: string;
    outcome: 'BURNED' | 'MANUAL_REVIEW';
    note: string | null;
    createdAt: string;
  } | null;
}

export interface DepositRequest {
  readonly identity: VerifiedToken;
  readonly idempotencyKey: string;
  readonly amountSatang: string;
  readonly fingerprint: string;
}

export interface DepositCheckout extends DepositRequest {
  readonly merchantId: string;
  readonly depositId: string;
  readonly provider: string;
  readonly preparePayment: () => Promise<PaymentInstructions>;
}

export interface DepositCreation {
  readonly body: DepositCreated;
  readonly replayed: boolean;
}

export abstract class DepositRepository {
  abstract lookup(
    request: DepositRequest,
  ): Promise<{ merchantId: string; saved: DepositCreated | null }>;
  abstract create(checkout: DepositCheckout): Promise<DepositCreation>;
  abstract find(
    identity: VerifiedToken,
    depositId: string,
  ): Promise<DepositView | null>;
}
