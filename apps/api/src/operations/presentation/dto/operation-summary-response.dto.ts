/** Shape only, from the FEAT-13 dev pack's `OperationSummary` schema. */
export class OperationSummaryResponseDto {
  operationId: string;
  kind: string;
  status: string;
  eventSeq: number;
  createdAt: string;
}

export class ListOperationsResponseDto {
  items: OperationSummaryResponseDto[];
  nextCursor: string | null;
}
