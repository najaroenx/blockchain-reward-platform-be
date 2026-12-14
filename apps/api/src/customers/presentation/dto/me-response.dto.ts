/** Shape only, from the FEAT-02 dev pack's `MeView` schema. */
export class MeResponseDto {
  customerId: string;
  phone: string;
  displayName: string | null;
  customerStatus: string;
  /** null while wallet provisioning is still pending. */
  walletAddress: string | null;
}
