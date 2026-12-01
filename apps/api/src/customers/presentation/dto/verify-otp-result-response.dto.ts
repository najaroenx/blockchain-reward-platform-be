/** Shape only, from the FEAT-02 dev pack's `VerifyOtpResult` schema. */
export class VerifyOtpResultResponseDto {
  customerId: string;
  phone: string;
  customerStatus: string;
  isNewCustomer: boolean;
  accessToken: string;
  expiresAt: string;
  /** The CUSTOMER_PROVISION operation tracking wallet creation; set only when isNewCustomer. */
  operationId: string | null;
}
