import {
  InvalidAdminSessionException,
  RoleForbiddenException,
} from '../../auth/application/exceptions/auth.exceptions';
import { VerifiedToken } from '../../auth/application/ports/token-verifier.port';
import { ActorKind } from '../../common/domain/enums';
import { MerchantNotFoundException } from './exceptions/merchant.exceptions';
import { GetMerchantUseCase } from './get-merchant.use-case';
import {
  AuthorizedMerchantViewer,
  MerchantView,
} from './ports/merchant-repository.port';

class FakeMerchantRepository {
  readonly byId = new Map<string, MerchantView>();
  readonly adminMerchant = new Map<string, string | null>();
  findCalls = 0;

  async authorizeViewer(
    identity: VerifiedToken,
  ): Promise<AuthorizedMerchantViewer> {
    if (identity.subject.kind === ActorKind.PLATFORM_ADMIN) {
      return { kind: 'PLATFORM_ADMIN' };
    }
    if (!this.adminMerchant.has(identity.subject.id)) {
      throw new InvalidAdminSessionException();
    }
    return {
      kind: 'MERCHANT_ADMIN',
      merchantId: this.adminMerchant.get(identity.subject.id) ?? null,
    };
  }

  async findById(merchantId: string): Promise<MerchantView | null> {
    this.findCalls += 1;
    return this.byId.get(merchantId) ?? null;
  }
}

function token(
  kind: 'PLATFORM_ADMIN' | 'MERCHANT_ADMIN' | 'CUSTOMER',
  id = 'act_1',
): VerifiedToken {
  if (kind === 'PLATFORM_ADMIN') {
    return {
      sessionId: 'ses_1',
      subject: { kind: 'PLATFORM_ADMIN', id },
    };
  }
  if (kind === 'CUSTOMER') {
    return {
      sessionId: 'ses_1',
      subject: { kind: 'CUSTOMER', id },
    };
  }
  return {
    sessionId: 'ses_1',
    subject: { kind: 'MERCHANT_ADMIN', id },
  };
}

describe('GetMerchantUseCase', () => {
  it('forbids CUSTOMER callers immediately', async () => {
    const repository = new FakeMerchantRepository();
    const useCase = new GetMerchantUseCase(repository);

    await expect(
      useCase.execute('mch_abcdef', token('CUSTOMER')),
    ).rejects.toBeInstanceOf(RoleForbiddenException);
    expect(repository.findCalls).toBe(0);
  });

  it('rejects malformed merchantId with MerchantNotFoundException before querying SQL', async () => {
    const repository = new FakeMerchantRepository();
    repository.adminMerchant.set('adm_1', 'mch_shopaa');
    const useCase = new GetMerchantUseCase(repository);

    for (const badId of [
      'mch_short',
      'MCH_UPPERCASE',
      'other_123456',
      '../x',
    ]) {
      await expect(
        useCase.execute(badId, token('PLATFORM_ADMIN')),
      ).rejects.toBeInstanceOf(MerchantNotFoundException);
      await expect(
        useCase.execute(badId, token('MERCHANT_ADMIN', 'adm_1')),
      ).rejects.toBeInstanceOf(MerchantNotFoundException);
    }
    expect(repository.findCalls).toBe(0);
  });

  it('enforces ownership for MERCHANT_ADMIN (200 own, 403 existing foreign, 404 unknown)', async () => {
    const repository = new FakeMerchantRepository();
    repository.byId.set('mch_shopaa', {
      merchantId: 'mch_shopaa',
      name: 'Shop A',
      status: 'PENDING',
      createdAt: new Date('2026-01-01T00:00:00Z'),
      activatedAt: null,
      walletAddress: '0x' + 'aa'.repeat(20),
      walletReady: false,
    });
    repository.byId.set('mch_shopbb', {
      merchantId: 'mch_shopbb',
      name: 'Shop B',
      status: 'ACTIVE',
      createdAt: new Date('2026-01-01T00:00:00Z'),
      activatedAt: new Date('2026-01-02T00:00:00Z'),
      walletAddress: '0x' + 'bb'.repeat(20),
      walletReady: true,
    });
    repository.adminMerchant.set('adm_a', 'mch_shopaa');
    repository.adminMerchant.set('adm_unbound', null);

    const useCase = new GetMerchantUseCase(repository);

    await expect(
      useCase.execute('mch_shopaa', token('MERCHANT_ADMIN', 'adm_a')),
    ).resolves.toMatchObject({
      merchantId: 'mch_shopaa',
      status: 'PENDING',
      wallet: { address: '0x' + 'aa'.repeat(20), ready: false },
    });

    await expect(
      useCase.execute('mch_shopbb', token('MERCHANT_ADMIN', 'adm_a')),
    ).rejects.toBeInstanceOf(RoleForbiddenException);

    await expect(
      useCase.execute('mch_shopbb', token('MERCHANT_ADMIN', 'adm_unbound')),
    ).rejects.toBeInstanceOf(RoleForbiddenException);

    await expect(
      useCase.execute('mch_missing1', token('MERCHANT_ADMIN', 'adm_a')),
    ).rejects.toBeInstanceOf(MerchantNotFoundException);
  });

  it('allows PLATFORM_ADMIN to view any existing merchant and returns 404 on missing', async () => {
    const repository = new FakeMerchantRepository();
    repository.byId.set('mch_shopbb', {
      merchantId: 'mch_shopbb',
      name: 'ร้านทดสอบ 2',
      status: 'ACTIVE',
      createdAt: new Date('2026-01-01T00:00:00Z'),
      activatedAt: new Date('2026-01-02T00:00:00Z'),
      walletAddress: '0x' + 'cd'.repeat(20),
      walletReady: true,
    });
    const useCase = new GetMerchantUseCase(repository);

    const result = await useCase.execute('mch_shopbb', token('PLATFORM_ADMIN'));
    expect(result.wallet).toEqual({
      address: '0x' + 'cd'.repeat(20),
      ready: true,
    });

    await expect(
      useCase.execute('mch_missing1', token('PLATFORM_ADMIN')),
    ).rejects.toBeInstanceOf(MerchantNotFoundException);
  });
});
