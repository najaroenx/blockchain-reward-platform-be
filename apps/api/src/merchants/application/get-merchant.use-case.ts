import { RoleForbiddenException } from '../../auth/application/exceptions/auth.exceptions';
import { VerifiedToken } from '../../auth/application/ports/token-verifier.port';
import { ActorKind } from '../../common/domain/enums';
import { MERCHANT_ID_PATTERN } from '../domain/merchant';
import { MerchantNotFoundException } from './exceptions/merchant.exceptions';
import { MerchantRepositoryPort } from './ports/merchant-repository.port';

export interface MerchantResult {
  readonly merchantId: string;
  readonly name: string;
  readonly status: string;
  readonly createdAt: Date;
  readonly activatedAt: Date | null;
  readonly wallet: { readonly address: string; readonly ready: boolean } | null;
}

export class GetMerchantUseCase {
  constructor(
    private readonly repository: Pick<
      MerchantRepositoryPort,
      'findById' | 'authorizeViewer'
    >,
  ) {}

  async execute(
    merchantId: string,
    identity: VerifiedToken,
  ): Promise<MerchantResult> {
    if (identity.subject.kind === ActorKind.CUSTOMER) {
      throw new RoleForbiddenException();
    }
    const viewer = await this.repository.authorizeViewer(identity);
    if (!MERCHANT_ID_PATTERN.test(merchantId)) {
      throw new MerchantNotFoundException(merchantId);
    }

    if (viewer.kind === 'MERCHANT_ADMIN' && viewer.merchantId !== merchantId) {
      const existing = await this.repository.findById(merchantId);
      if (existing) {
        throw new RoleForbiddenException();
      }
      throw new MerchantNotFoundException(merchantId);
    }

    const merchant = await this.repository.findById(merchantId);
    if (!merchant) {
      throw new MerchantNotFoundException(merchantId);
    }
    return {
      merchantId: merchant.merchantId,
      name: merchant.name,
      status: merchant.status,
      createdAt: merchant.createdAt,
      activatedAt: merchant.activatedAt,
      wallet: merchant.walletAddress
        ? { address: merchant.walletAddress, ready: merchant.walletReady }
        : null,
    };
  }
}
