import { VerifiedToken } from '../../../auth/application/ports/token-verifier.port';
import { PreparedIdempotency } from '../../../idempotency/idempotency-request';
import { DepositStatus } from '../../domain/deposit';

export type ManualDeposit = {
  depositId: string;
  merchantId: string;
  amountSatang: string;
  amountBase: string;
  status: 'CONFIRMED';
  confirmedAt: string;
};

export interface DepositView {
  depositId: string;
  amountSatang: string;
  amountBase: string;
  status: DepositStatus;
  createdAt: string;
  confirmedAt: string | null;
  mintedAt: string | null;
  verification?: {
    operatorId: string | null;
    merchantId: string;
    reference: string;
    checkedAt: string;
    rejection: string | null;
  };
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

export interface DepositRequest extends PreparedIdempotency {
  readonly identity: VerifiedToken;
  readonly merchantId: string;
  readonly amountSatang: string;
}

export abstract class DepositRepository {
  abstract create(
    request: DepositRequest,
  ): Promise<{ body: ManualDeposit; replayed: boolean }>;
  abstract find(
    identity: VerifiedToken,
    depositId: string,
  ): Promise<DepositView | null>;
}
