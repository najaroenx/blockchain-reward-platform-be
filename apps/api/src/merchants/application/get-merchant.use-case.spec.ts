import { MerchantNotFoundException } from './exceptions/merchant.exceptions';
import { GetMerchantUseCase } from './get-merchant.use-case';
import {
  MerchantRepositoryPort,
  MerchantView,
  OnboardMerchantResult,
  OnboardMerchantWrite,
} from './ports/merchant-repository.port';

class FakeMerchantRepository implements MerchantRepositoryPort {
  readonly byId = new Map<string, MerchantView>();

  async onboard(input: OnboardMerchantWrite): Promise<OnboardMerchantResult> {
    return {
      replay: false,
      responseStatus: input.responseStatus,
      responseBody: input.responseBody,
    };
  }

  async findById(merchantId: string): Promise<MerchantView | null> {
    return this.byId.get(merchantId) ?? null;
  }
}

describe('GetMerchantUseCase', () => {
  it('throws MerchantNotFoundException when no row matches', async () => {
    const useCase = new GetMerchantUseCase(new FakeMerchantRepository());

    await expect(useCase.execute('mch_missing')).rejects.toBeInstanceOf(
      MerchantNotFoundException,
    );
  });

  it('reports wallet as null when none was provisioned yet', async () => {
    const repository = new FakeMerchantRepository();
    repository.byId.set('mch_1', {
      merchantId: 'mch_1',
      name: 'ร้านทดสอบ',
      status: 'PENDING',
      createdAt: new Date('2026-01-01T00:00:00Z'),
      activatedAt: null,
      walletAddress: null,
      walletReady: false,
    });
    const useCase = new GetMerchantUseCase(repository);

    const result = await useCase.execute('mch_1');

    expect(result.wallet).toBeNull();
    expect(result.status).toBe('PENDING');
  });

  it('reports wallet.ready only once the wallet is LIVE', async () => {
    const repository = new FakeMerchantRepository();
    repository.byId.set('mch_2', {
      merchantId: 'mch_2',
      name: 'ร้านทดสอบ 2',
      status: 'ACTIVE',
      createdAt: new Date('2026-01-01T00:00:00Z'),
      activatedAt: new Date('2026-01-02T00:00:00Z'),
      walletAddress: '0x' + 'cd'.repeat(20),
      walletReady: true,
    });
    const useCase = new GetMerchantUseCase(repository);

    const result = await useCase.execute('mch_2');

    expect(result.wallet).toEqual({
      address: '0x' + 'cd'.repeat(20),
      ready: true,
    });
  });
});
