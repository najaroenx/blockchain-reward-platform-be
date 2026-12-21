import { VerifiedToken } from '../../../auth/application/ports/token-verifier.port';
import { IdempotencyOperation } from '../../../idempotency/idempotency-scope';
import { prepareIdempotency } from '../../../idempotency/idempotency-request';
import { DepositError } from '../deposit.error';
import { DepositRepository } from '../ports/deposit.repository';

export class DepositsUseCase {
  constructor(private readonly repository: DepositRepository) {}

  create(
    identity: VerifiedToken,
    key: string | undefined,
    input: { merchantId: string; amountSatang: string },
  ) {
    const request = prepareIdempotency({
      actor: identity.subject,
      operation: IdempotencyOperation.CREATE_DEPOSIT,
      key,
      payload: input,
    });
    return this.repository.create({ ...request, identity, ...input });
  }

  async get(identity: VerifiedToken, depositId: string) {
    const deposit = await this.repository.find(identity, depositId);
    if (!deposit)
      throw new DepositError('DEPOSIT_NOT_FOUND', 'Deposit was not found.');
    return deposit;
  }
}
