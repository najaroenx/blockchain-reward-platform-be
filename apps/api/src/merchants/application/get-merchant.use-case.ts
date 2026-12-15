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

/** `GET /api/v1/merchants/:id` — reads the projection only, never the chain (sequence steps 42–44). */
export class GetMerchantUseCase {
  constructor(
    private readonly repository: Pick<MerchantRepositoryPort, 'findById'>,
  ) {}

  async execute(merchantId: string): Promise<MerchantResult> {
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
