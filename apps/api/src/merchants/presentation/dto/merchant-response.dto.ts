/** Shape only, from the FEAT-01 dev pack's `Merchant` schema. */
export class MerchantResponseDto {
  merchantId: string;
  name: string;
  status: 'PENDING' | 'ACTIVE';
  createdAt: string;
  activatedAt: string | null;
  wallet: {
    address: string;
    ready: boolean;
  };
}
