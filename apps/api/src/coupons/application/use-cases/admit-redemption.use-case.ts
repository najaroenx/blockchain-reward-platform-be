import { VerifiedToken } from '../../../auth/application/ports/token-verifier.port';
import {
  RedeemAdmissionRepository,
  RedeemDeployment,
} from '../ports/redeem-admission.repository';
import {
  RedeemAdmissionError,
  walletForbidden,
} from '../redeem-admission.error';

export class AdmitRedemptionUseCase {
  constructor(
    private readonly repository: RedeemAdmissionRepository,
    private readonly deployment: RedeemDeployment | null,
  ) {}

  async execute(
    identity: VerifiedToken,
    typeId: string,
    idempotencyKey: string,
  ) {
    if (!this.deployment) {
      throw new RedeemAdmissionError(
        'REDEEM_UNAVAILABLE',
        'Coupon redemption is disabled for this deployment.',
      );
    }
    if (
      identity.subject.kind !== 'MERCHANT_ADMIN' &&
      identity.subject.kind !== 'CUSTOMER'
    ) {
      throw walletForbidden();
    }
    return this.repository.admit({
      identity,
      deployment: this.deployment,
      typeId,
      idempotencyKey,
    });
  }
}
