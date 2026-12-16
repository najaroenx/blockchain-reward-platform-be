import { VerifiedToken } from '../../../auth/application/ports/token-verifier.port';
import { satangToBase } from '../../domain/deposit';
import { DepositPayments } from '../ports/deposit-payments.port';
import { DepositCreated, DepositRepository } from '../ports/deposit.repository';
import { DepositsUseCase } from './deposits.use-case';

class FakeDepositRepository extends DepositRepository {
  lookup = jest.fn<
    ReturnType<DepositRepository['lookup']>,
    Parameters<DepositRepository['lookup']>
  >();
  create = jest.fn<
    ReturnType<DepositRepository['create']>,
    Parameters<DepositRepository['create']>
  >();
  find = jest.fn<
    ReturnType<DepositRepository['find']>,
    Parameters<DepositRepository['find']>
  >();
}

class FakeDepositPayments extends DepositPayments {
  readonly provider = 'test';
  prepare = jest.fn<
    ReturnType<DepositPayments['prepare']>,
    Parameters<DepositPayments['prepare']>
  >();
}

const identity: VerifiedToken = {
  subject: { kind: 'MERCHANT_ADMIN', id: 'adm_test' },
  sessionId: 'ses_test',
};
const limits = { min: 2000n, max: 5000000n };
const accepted: DepositCreated = {
  depositId: 'dep_test',
  amountSatang: '10050',
  amountBase: '100500000000000000000',
  status: 'PENDING_PAYMENT',
  paymentUrl: 'https://payments.invalid/deposits/test',
  expiresAt: '2030-01-01T00:00:00.000Z',
};

describe('DepositsUseCase', () => {
  let repository: FakeDepositRepository;
  let payments: FakeDepositPayments;
  let service: DepositsUseCase;

  beforeEach(() => {
    repository = new FakeDepositRepository();
    repository.lookup.mockResolvedValue({
      merchantId: 'mch_test',
      saved: null,
    });
    repository.create.mockImplementation(async ({ preparePayment }) => {
      await preparePayment();
      return { body: accepted, replayed: false };
    });
    payments = new FakeDepositPayments();
    service = new DepositsUseCase(repository, payments, limits);
  });

  it('prepares the same checkout reference across retries and persists the authorized merchant', async () => {
    payments.prepare.mockResolvedValue({
      status: 'PENDING_PAYMENT',
      reference: 'psp_reference',
      url: accepted.paymentUrl,
      expiresAt: new Date(Date.now() + 60000),
    });
    await expect(
      service.create(identity, 'deposit-test-key', '10050'),
    ).resolves.toEqual({ body: accepted, replayed: false });
    await service.create(identity, 'deposit-test-key', '10050');
    const [reference, amount] = payments.prepare.mock.calls[0];
    expect(payments.prepare.mock.calls).toEqual([
      [reference, '10050'],
      [reference, '10050'],
    ]);
    expect(amount).toBe('10050');
    expect(repository.create).toHaveBeenCalledWith(
      expect.objectContaining({
        identity,
        merchantId: 'mch_test',
        depositId: 'dep_' + reference,
        provider: 'test',
      }),
    );
  });

  it('replays an existing acknowledgement without preparing a new checkout', async () => {
    repository.lookup.mockResolvedValue({
      merchantId: 'mch_test',
      saved: accepted,
    });
    await expect(
      new DepositsUseCase(repository, null, limits).create(
        identity,
        'deposit-test-key',
        '10050',
      ),
    ).resolves.toEqual({ body: accepted, replayed: true });
    expect(payments.prepare).not.toHaveBeenCalled();
    expect(repository.create).not.toHaveBeenCalled();
  });

  it('rejects amounts outside the configured range before contacting the provider', async () => {
    await expect(
      service.create(identity, 'deposit-test-key', '1999'),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(payments.prepare).not.toHaveBeenCalled();
  });

  it.each([
    { url: 'http://payments.invalid', expiresIn: 60_000 },
    { url: 'https://untrusted@payments.invalid', expiresIn: 60_000 },
    { url: 'https://payments.invalid', expiresIn: -1 },
  ])(
    'rejects invalid checkout instructions %p without persisting a deposit',
    async ({ url, expiresIn }) => {
      payments.prepare.mockResolvedValue({
        status: 'PENDING_PAYMENT',
        reference: 'psp_reference',
        url,
        expiresAt: new Date(Date.now() + expiresIn),
      });
      await expect(
        service.create(identity, 'deposit-test-key', '10050'),
      ).rejects.toMatchObject({ code: 'PAYMENT_UNAVAILABLE' });
      expect(repository.create).toHaveBeenCalledTimes(1);
    },
  );

  it('rejects a successful payment for a different satang amount', async () => {
    payments.prepare.mockResolvedValue({
      status: 'CONFIRMED',
      reference: 'psp_reference',
      amountSatang: '10051',
      expiresAt: new Date(Date.now() + 60000),
    });
    await expect(
      service.create(identity, 'deposit-test-key', '10050'),
    ).rejects.toMatchObject({ code: 'PAYMENT_UNAVAILABLE' });
  });

  it('returns not found for a deposit outside the merchant query', async () => {
    repository.find.mockResolvedValue(null);
    await expect(service.get(identity, 'dep_unknown')).rejects.toMatchObject({
      code: 'DEPOSIT_NOT_FOUND',
    });
    expect(repository.find).toHaveBeenCalledWith(identity, 'dep_unknown');
  });
});

describe('satangToBase', () => {
  it.each([
    ['2000', '20000000000000000000'],
    ['10050', '100500000000000000000'],
    ['5000000', '50000000000000000000000'],
  ])('converts %s satang exactly', (sent, expected) => {
    expect(satangToBase(sent)).toBe(expected);
  });
});
