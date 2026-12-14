/** Shape only, from the FEAT-05 dev pack's `TransferAccepted` schema. */
export class TransferAcceptedResponseDto {
  operationId: string;
  status: string;
  pointTypeId: string;
  recipientCount: number;
  totalAmount: string;
  stepCount: number;
  reservedUntilFinal: boolean;
}
