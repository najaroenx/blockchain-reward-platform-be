import { MissingIdempotencyKeyException } from './exceptions/merchant.exceptions';
import { OnboardMerchantUseCase } from './onboard-merchant.use-case';
import {
  MerchantRepositoryPort,
  MerchantView,
  OnboardMerchantResult,
  OnboardMerchantWrite,
} from './ports/merchant-repository.port';
import { PasswordHasherPort } from './ports/password-hasher.port';
import {
  ProvisionedWallet,
  WalletProvisionerPort,
} from './ports/wallet-provisioner.port';
import { OnboardMerchantCommand } from './dto/onboard-merchant-command.dto';

class FakeMerchantRepository implements MerchantRepositoryPort {
  lastWrite: OnboardMerchantWrite | undefined;
  nextResult: OnboardMerchantResult | undefined;
  calls = 0;

  async onboard(input: OnboardMerchantWrite): Promise<OnboardMerchantResult> {
    this.calls += 1;
    this.lastWrite = input;
    return (
      this.nextResult ?? {
        replay: false,
        responseStatus: input.responseStatus,
        responseBody: input.responseBody,
      }
    );
  }

  async findById(): Promise<MerchantView | null> {
    return null;
  }
}

class FakeWalletProvisioner implements WalletProvisionerPort {
  async createWallet(): Promise<ProvisionedWallet> {
    return { address: '0x' + 'ab'.repeat(20), keyRef: 'local/fake' };
  }
}

class FakePasswordHasher implements PasswordHasherPort {
  async hash(plain: string): Promise<string> {
    return `hashed:${plain}`;
  }

  async verify(): Promise<boolean> {
    return true;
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

  it('returns the stored replay response verbatim when the repository reports a replay', async () => {
    const repository = new FakeMerchantRepository();
    repository.nextResult = {
      replay: true,
      responseStatus: 201,
      responseBody: { merchantId: 'mch_replayed' },
    };
    const useCase = new OnboardMerchantUseCase(
      repository,
      new FakeWalletProvisioner(),
      new FakePasswordHasher(),
    );

    const outcome = await useCase.execute(command());

    expect(outcome.httpStatus).toBe(201);
    expect(outcome.body).toEqual({ merchantId: 'mch_replayed' });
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
});
