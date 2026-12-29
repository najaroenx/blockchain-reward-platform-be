import { InvalidAdminSessionException } from '../../auth/application/exceptions/auth.exceptions';
import {
  IdempotencyInProgressException,
  IdempotencyKeyConflictException,
} from '../../idempotency/idempotency.exceptions';
import {
  AccountDisabledException,
  InvalidMerchantSignupException,
  MerchantAlreadyBoundException,
  MerchantWalletUnavailableException,
  MissingIdempotencyKeyException,
} from './exceptions/merchant.exceptions';
import { OnboardMerchantUseCase } from './onboard-merchant.use-case';
import {
  AdminSessionLookup,
  AdmitMerchantWrite,
  MerchantRepositoryPort,
  MerchantSignupStore,
  MerchantView,
  SavedMerchantSignup,
} from './ports/merchant-repository.port';
import {
  ProvisionedWallet,
  WalletProvisionerPort,
} from './ports/wallet-provisioner.port';
import { OnboardMerchantCommand } from './dto/onboard-merchant-command.dto';

class FakeMerchantRepository
  implements MerchantRepositoryPort, MerchantSignupStore
{
  lastWrite: AdmitMerchantWrite | undefined;
  signup: SavedMerchantSignup | null = null;
  adminLookup: AdminSessionLookup = {
    status: 'LIVE',
    adminId: 'adm_1',
    merchantId: null,
  };
  lockCalls = 0;
  admitCalls = 0;

  withSignupLock<T>(
    _scope: string,
    work: (store: MerchantSignupStore) => Promise<T>,
  ): Promise<T> {
    this.lockCalls += 1;
    return work(this);
  }

  async inspectAdminSession(): Promise<AdminSessionLookup> {
    return this.adminLookup;
  }

  async findSignup(): Promise<SavedMerchantSignup | null> {
    return this.signup;
  }

  async admitMerchant(
    input: AdmitMerchantWrite,
  ): Promise<{ httpStatus: number; body: Record<string, unknown> }> {
    this.admitCalls += 1;
    this.lastWrite = input;

    if (this.signup) {
      if (this.signup.fingerprint !== input.fingerprint) {
        throw new IdempotencyKeyConflictException(
          `${input.scope}:${input.idempotencyKey}`,
        );
      }
      if (
        this.signup.responseStatus === null ||
        this.signup.responseBody === null
      ) {
        throw new IdempotencyInProgressException(
          `${input.scope}:${input.idempotencyKey}`,
        );
      }
      return {
        httpStatus: this.signup.responseStatus,
        body: this.signup.responseBody,
      };
    }

    if (this.adminLookup.status === 'DISABLED') {
      throw new AccountDisabledException();
    }
    if (this.adminLookup.status !== 'LIVE') {
      throw new InvalidAdminSessionException();
    }
    if (
      this.adminLookup.merchantId !== null ||
      input.wallet === null ||
      input.responseBody === null
    ) {
      throw new MerchantAlreadyBoundException();
    }

    this.adminLookup = {
      ...this.adminLookup,
      merchantId: input.merchantId,
    };
    this.signup = {
      fingerprint: input.fingerprint,
      responseStatus: input.responseStatus,
      responseBody: input.responseBody,
    };
    return {
      httpStatus: input.responseStatus,
      body: input.responseBody,
    };
  }

  async authorizeViewer(): Promise<{ readonly kind: 'PLATFORM_ADMIN' }> {
    return { kind: 'PLATFORM_ADMIN' };
  }

  async findById(): Promise<MerchantView | null> {
    return null;
  }
}

class FakeWalletProvisioner implements WalletProvisionerPort {
  async createWallet(): Promise<ProvisionedWallet> {
    return {
      address: '0x' + 'ab'.repeat(20),
      keyRef: 'mock-kms://merchant/fake',
    };
  }
}

function command(
  overrides: Partial<OnboardMerchantCommand> = {},
): OnboardMerchantCommand {
  return {
    idempotencyKey: '11111111-2222-3333-4444-555555555555',
    name: 'ร้านกาแฟสุขใจ',
    adminId: 'adm_1',
    sessionId: 'ses_1',
    ...overrides,
  };
}

describe('OnboardMerchantUseCase', () => {
  it('rejects missing or invalid Idempotency-Key and invalid name bounds before touching DB or KMS', async () => {
    const repository = new FakeMerchantRepository();
    const wallets = new FakeWalletProvisioner();
    const createWallet = jest.spyOn(wallets, 'createWallet');
    const useCase = new OnboardMerchantUseCase(repository, wallets);

    await expect(
      useCase.execute(command({ idempotencyKey: undefined })),
    ).rejects.toBeInstanceOf(MissingIdempotencyKeyException);
    await expect(
      useCase.execute(command({ idempotencyKey: '' })),
    ).rejects.toBeInstanceOf(MissingIdempotencyKeyException);
    await expect(
      useCase.execute(command({ idempotencyKey: 'short' })),
    ).rejects.toBeInstanceOf(InvalidMerchantSignupException);
    await expect(
      useCase.execute(command({ idempotencyKey: '  padded-key-123  ' })),
    ).rejects.toBeInstanceOf(InvalidMerchantSignupException);
    await expect(
      useCase.execute(command({ idempotencyKey: 'k'.repeat(256) })),
    ).rejects.toBeInstanceOf(InvalidMerchantSignupException);
    await expect(
      useCase.execute(command({ name: '   ' })),
    ).rejects.toBeInstanceOf(InvalidMerchantSignupException);
    await expect(
      useCase.execute(command({ name: 'ก'.repeat(201) })),
    ).rejects.toBeInstanceOf(InvalidMerchantSignupException);

    expect(repository.lockCalls).toBe(0);
    expect(createWallet).not.toHaveBeenCalled();
  });

  it('accepts up to 200 NFC-trimmed characters and builds a PENDING merchant with wallet.ready=false', async () => {
    const repository = new FakeMerchantRepository();
    const wallets = new FakeWalletProvisioner();
    const useCase = new OnboardMerchantUseCase(repository, wallets);
    const maxName = 'ก'.repeat(200);

    const outcome = await useCase.execute(command({ name: `  ${maxName}  ` }));

    expect(outcome.httpStatus).toBe(201);
    expect(outcome.body).toMatchObject({
      name: maxName,
      status: 'PENDING',
      admin: { adminId: 'adm_1' },
      wallet: { address: '0x' + 'ab'.repeat(20), ready: false },
      provisioning: { status: 'PENDING' },
    });
    expect(outcome.body.admin).toEqual({ adminId: 'adm_1' });
    expect(repository.lastWrite?.scope).toBe('merchant_admin:adm_1');
  });

  it('checks disabled_at before session validity and leaves KMS untouched', async () => {
    const repository = new FakeMerchantRepository();
    const wallets = new FakeWalletProvisioner();
    const createWallet = jest.spyOn(wallets, 'createWallet');
    const useCase = new OnboardMerchantUseCase(repository, wallets);

    repository.adminLookup = { status: 'DISABLED' };
    await expect(useCase.execute(command())).rejects.toBeInstanceOf(
      AccountDisabledException,
    );

    repository.adminLookup = { status: 'MISSING_OR_INVALID_SESSION' };
    await expect(useCase.execute(command())).rejects.toBeInstanceOf(
      InvalidAdminSessionException,
    );

    expect(createWallet).not.toHaveBeenCalled();
    expect(repository.admitCalls).toBe(0);
  });

  it('replays a completed signup even after merchantId is set without calling createWallet again', async () => {
    const repository = new FakeMerchantRepository();
    const wallets = new FakeWalletProvisioner();
    const createWallet = jest.spyOn(wallets, 'createWallet');
    const useCase = new OnboardMerchantUseCase(repository, wallets);

    const first = await useCase.execute(
      command({ name: '  ร้านชาเขียวมัทฉะ  ' }),
    );
    expect(createWallet).toHaveBeenCalledTimes(1);
    expect(repository.adminLookup).toMatchObject({
      status: 'LIVE',
      merchantId: first.body.merchantId,
    });

    const replay = await useCase.execute(command({ name: 'ร้านชาเขียวมัทฉะ' }));
    expect(replay).toEqual(first);
    expect(createWallet).toHaveBeenCalledTimes(1);

    await expect(
      useCase.execute(command({ name: 'ชื่อร้านใหม่ไม่ตรงเดิม' })),
    ).rejects.toBeInstanceOf(IdempotencyKeyConflictException);
    expect(createWallet).toHaveBeenCalledTimes(1);
  });

  it('rejects a fresh Idempotency-Key when admin already has a merchant without calling createWallet', async () => {
    const repository = new FakeMerchantRepository();
    const wallets = new FakeWalletProvisioner();
    const createWallet = jest.spyOn(wallets, 'createWallet');
    const useCase = new OnboardMerchantUseCase(repository, wallets);

    repository.adminLookup = {
      status: 'LIVE',
      adminId: 'adm_1',
      merchantId: 'mch_existing1',
    };

    await expect(
      useCase.execute(
        command({
          idempotencyKey: '44444444-5555-6666-7777-888888888888',
          name: 'ร้านที่สอง',
        }),
      ),
    ).rejects.toBeInstanceOf(MerchantAlreadyBoundException);
    expect(createWallet).not.toHaveBeenCalled();
  });

  it('throws MerchantWalletUnavailableException and writes nothing when KMS is unavailable', async () => {
    const repository = new FakeMerchantRepository();
    const useCase = new OnboardMerchantUseCase(repository, null);

    await expect(useCase.execute(command())).rejects.toBeInstanceOf(
      MerchantWalletUnavailableException,
    );
    expect(repository.admitCalls).toBe(0);
  });
});
