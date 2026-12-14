/** Shape only, from the FEAT-04 dev pack's `CreatePointTypeAccepted` schema. */
export class CreatePointTypeAcceptedResponseDto {
  pointTypeId: string;
  name: string;
  symbol: string;
  decimals: number;
  status: string;
  operationId: string;
}
