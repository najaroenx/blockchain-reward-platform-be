/** Shape only, from the FEAT-01 dev pack's `Operation` schema. */
export class OperationStepResponseDto {
  index: number;
  name: string;
  status: string;
  txHash: string | null;
  nonce: number | null;
}

export class OperationResponseDto {
  operationId: string;
  kind: string;
  status: string;
  createdAt: string;
  finalizedAt: string | null;
  steps: OperationStepResponseDto[];
}
