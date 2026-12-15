import {
  MerchantWalletUnavailableException,
  MissingIdempotencyKeyException,
} from './exceptions/merchant.exceptions';
import { OnboardMerchantUseCase } from './onboard-merchant.use-case';
import {
  MerchantRepositoryPort,
  MerchantSignupStore,
  MerchantView,
  OnboardMerchantWrite,
  SavedMerchantSignup,
} from './ports/merchant-repository.port';
import { PasswordHasherPort } from './ports/password-hasher.port';
import {
  ProvisionedWallet,
  WalletProvisionerPort,
} from './ports/wallet-provisioner.port';
import { OnboardMerchantCommand } from './dto/onboard-merchant-command.dto';

class FakeMerchantRepository
  implements MerchantRepositoryPort, MerchantSignupStore
{
  lastWrite: OnboardMerchantWrite | undefined;
  signup: SavedMerchantSignup | null = null;
  calls = 0;

  withSignupLock<T>(
    _scope: string,
    work: (store: MerchantSignupStore) => Promise<T>,
  ): Promise<T> {
    return work(this);
  }

  async findSignup(): Promise<SavedMerchantSignup | null> {
    return this.signup;
  }

  async hasAdminEmail(): Promise<boolean> {
    return false;
  }

  async onboard(input: OnboardMerchantWrite): Promise<void> {
    this.calls += 1;
    this.lastWrite = input;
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

class FakePasswordHasher implements PasswordHasherPort {
  async hash(plain: string): Promise<string> {
    return `hashed:${plain}`;
  }

  async verify(hashed: string, plain: string): Promise<boolean> {
    return hashed === 'hashed:' + plain;
  }
}

function command(
  overrides: Partial<OnboardMerchantCommand> = {},
): OnboardMerchantCommand {
  return {
    idempotencyKey: '11111111-2222-3333-4444-555555555555',
    name: 'ร้านกาแฟสุขใจ',
    admin: {
      email: 'Owner@Shop.CO.TH',
      password: 'correct-horse-battery-staple',
      displayName: 'เจ้าของร้าน',
    },
    ...overrides,
  };
}

describe('OnboardMerchantUseCase', () => {
  it('rejects a request with no Idempotency-Key before touching the repository', async () => {
    const repository = new FakeMerchantRepository();
    const useCase = new OnboardMerchantUseCase(
      repository,
      new FakeWalletProvisioner(),
      new FakePasswordHasher(),
    );

    await expect(
      useCase.execute(command({ idempotencyKey: undefined })),
    ).rejects.toBeInstanceOf(MissingIdempotencyKeyException);
    expect(repository.calls).toBe(0);
  });

  it('normalizes the admin email into scope and the stored row, independent of the email used in the response body', async () => {
    const repository = new FakeMerchantRepository();
    const useCase = new OnboardMerchantUseCase(
      repository,
      new FakeWalletProvisioner(),
      new FakePasswordHasher(),
    );

    await useCase.execute(command());

    expect(repository.lastWrite?.adminEmailNormalized).toBe('owner@shop.co.th');
    expect(repository.lastWrite?.scope.startsWith('anon:')).toBe(true);
    expect(repository.lastWrite?.adminEmail).toBe('Owner@Shop.CO.TH');
  });

  it('produces the same fingerprint for the same body and a different one for a different body', async () => {
    const repository = new FakeMerchantRepository();
    const useCase = new OnboardMerchantUseCase(
      repository,
      new FakeWalletProvisioner(),
      new FakePasswordHasher(),
    );

    await useCase.execute(command());
    const first = repository.lastWrite?.fingerprint;

    await useCase.execute(command());
    const second = repository.lastWrite?.fingerprint;

    await useCase.execute(command({ name: 'ร้านอื่น' }));
    const third = repository.lastWrite?.fingerprint;

    expect(first).toBe(second);
    expect(first).not.toBe(third);
  });

  it('hashes the password and never forwards the plaintext to the repository', async () => {
    const repository = new FakeMerchantRepository();
    const useCase = new OnboardMerchantUseCase(
      repository,
      new FakeWalletProvisioner(),
      new FakePasswordHasher(),
    );

    await useCase.execute(command());

    expect(repository.lastWrite?.adminPasswordHash).toBe(
      'hashed:correct-horse-battery-staple',
    );
  });

  it('replays a matching request before hashing or reserving another wallet', async () => {
    const repository = new FakeMerchantRepository();
    const wallets = new FakeWalletProvisioner();
    const hasher = new FakePasswordHasher();
    const useCase = new OnboardMerchantUseCase(repository, wallets, hasher);
    await useCase.execute(command());
    repository.signup = {
      fingerprint: repository.lastWrite!.fingerprint,
      adminPasswordHash: repository.lastWrite!.adminPasswordHash,
      responseStatus: 201,
      responseBody: { merchantId: 'mch_replayed' },
    };
    const reserveWallet = jest.spyOn(wallets, 'createWallet');
    const hashPassword = jest.spyOn(hasher, 'hash');

    const outcome = await useCase.execute(command());

    expect(outcome.httpStatus).toBe(201);
    expect(outcome.body).toEqual({ merchantId: 'mch_replayed' });
    expect(repository.calls).toBe(1);
    expect(reserveWallet).not.toHaveBeenCalled();
    expect(hashPassword).not.toHaveBeenCalled();
  });

  it('builds a fresh 201 body carrying the provisioned wallet address and a PENDING operation', async () => {
    const repository = new FakeMerchantRepository();
    const useCase = new OnboardMerchantUseCase(
      repository,
      new FakeWalletProvisioner(),
      new FakePasswordHasher(),
    );

    const outcome = await useCase.execute(command());

    expect(outcome.httpStatus).toBe(201);
    expect(outcome.body.status).toBe('PENDING');
    expect((outcome.body.wallet as { address: string }).address).toBe(
      '0x' + 'ab'.repeat(20),
    );
    expect((outcome.body.provisioning as { status: string }).status).toBe(
      'PENDING',
    );
  });

  it('leaves no signup when the wallet provider is unavailable', async () => {
    const repository = new FakeMerchantRepository();
    const hasher = new FakePasswordHasher();
    const hashPassword = jest.spyOn(hasher, 'hash');
    const useCase = new OnboardMerchantUseCase(repository, null, hasher);

    await expect(useCase.execute(command())).rejects.toBeInstanceOf(
      MerchantWalletUnavailableException,
    );
    expect(repository.calls).toBe(0);
    expect(hashPassword).not.toHaveBeenCalled();
  });
});
