/**
 * Shape only, merged from every dev pack that documents `GET
 * /v1/operations/{operationId}` (FEAT-01/04/05/07/08/09/10/11's simpler
 * shape, plus FEAT-13's richer one: `eventSeq`/`terminal`/`errorNote`/
 * `events`). FEAT-13 is the authoritative source for this endpoint since
 * it's specifically about operation status.
 */
export class OperationStepResponseDto {
  index: number;
  name: string;
  status: string;
  txHash: string | null;
  nonce: number | null;
}

export class OperationEventResponseDto {
  seq: number;
  fromStatus: string | null;
  toStatus: string;
  actor: 'SYSTEM' | 'MERCHANT_ADMIN' | 'CUSTOMER' | 'PLATFORM_ADMIN';
  txHash: string | null;
  createdAt: string;
}

export class OperationResponseDto {
  operationId: string;
  kind: string;
  status: string;
  eventSeq: number;
  createdAt: string;
  finalizedAt: string | null;
  /** true once `status` is FINALIZED or CHAIN_REVERTED — stop polling. */
  terminal: boolean;
  errorNote: string | null;
  steps: OperationStepResponseDto[];
  events: OperationEventResponseDto[];
}
