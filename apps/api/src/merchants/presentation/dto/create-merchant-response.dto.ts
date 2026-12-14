/** Shape only, from the FEAT-01 dev pack's `CreateMerchantResponse` schema. */
export class CreateMerchantResponseDto {
  merchantId: string;
  name: string;
  status: 'PENDING' | 'ACTIVE';
  createdAt: string;
  admin: {
    adminId: string;
    email: string;
  };
  wallet: {
    address: string;
  };
  provisioning: {
    operationId: string;
    status: string;
  };
}
