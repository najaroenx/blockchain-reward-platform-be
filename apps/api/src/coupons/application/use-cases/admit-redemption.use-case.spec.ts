import { VerifiedToken } from '../../../auth/application/ports/token-verifier.port';
import { redeemTypeIdSchema } from '../../domain/redeem-type';
import {
  RedeemAccepted,
  RedeemAdmissionRepository,
} from '../ports/redeem-admission.repository';
import { RedeemAdmissionError } from '../redeem-admission.error';
import { AdmitRedemptionUseCase } from './admit-redemption.use-case';

class FakeRedeemAdmissionRepository extends RedeemAdmissionRepository {
  admit = jest.fn<
    ReturnType<RedeemAdmissionRepository['admit']>,
    Parameters<RedeemAdmissionRepository['admit']>
  >();
}

const identity: VerifiedToken = {
  sessionId: 'ses_test',
  subject: { kind: 'CUSTOMER', id: 'cust_test' },
};
const deployment = {
  chainId: '31337',
  couponContractAddress: '0x' + '44'.repeat(20),
};
const accepted: RedeemAccepted = {
  operationId: 'op_test',
  typeId: '1',
  amount: '1',
  status: 'PENDING',
};

describe('AdmitRedemptionUseCase', () => {
  let repository: FakeRedeemAdmissionRepository;

  beforeEach(() => {
    repository = new FakeRedeemAdmissionRepository();
  });

  it('forwards the verified session and the configured deployment', async () => {
    repository.admit.mockResolvedValue(accepted);
    await expect(
      new AdmitRedemptionUseCase(repository, deployment).execute(
        identity,
        '1',
        'key-test',
      ),
    ).resolves.toEqual(accepted);
    expect(repository.admit).toHaveBeenCalledWith({
      identity,
      deployment,
      typeId: '1',
      idempotencyKey: 'key-test',
    });
  });

  it('rejects when there is no enabled deployment', async () => {
    await expect(
      new AdmitRedemptionUseCase(repository, null).execute(
        identity,
        '1',
        'key-test',
      ),
    ).rejects.toMatchObject({ code: 'REDEEM_UNAVAILABLE' });
    expect(repository.admit).not.toHaveBeenCalled();
  });

  it('rejects a platform administrator instead of using a platform wallet', async () => {
    const privileged: VerifiedToken = {
      ...identity,
      subject: { kind: 'PLATFORM_ADMIN', id: 'adm_test' },
    };
    await expect(
      new AdmitRedemptionUseCase(repository, deployment).execute(
        privileged,
        '1',
        'key-test',
      ),
    ).rejects.toMatchObject({ code: 'WALLET_FORBIDDEN' });
    expect(repository.admit).not.toHaveBeenCalled();
  });

  it('preserves the admission error from the repository', async () => {
    const error = new RedeemAdmissionError(
      'IDEMPOTENCY_KEY_REUSED',
      'Key already used',
    );
    repository.admit.mockRejectedValue(error);
    await expect(
      new AdmitRedemptionUseCase(repository, deployment).execute(
        identity,
        '1',
        'key-test',
      ),
    ).rejects.toBe(error);
  });
});

describe('redeemTypeIdSchema', () => {
  it('preserves the full uint256 value as a string', () => {
    const maximum = ((1n << 256n) - 1n).toString();
    expect(redeemTypeIdSchema.parse(maximum)).toBe(maximum);
  });

  it.each([null, '0', 1, '-1', '01', ' 1', '1.0', (1n << 256n).toString()])(
    'rejects the noncanonical or out-of-range type ID %p',
    (typeId) =>
      expect(redeemTypeIdSchema.safeParse(typeId).success).toBe(false),
  );
});
