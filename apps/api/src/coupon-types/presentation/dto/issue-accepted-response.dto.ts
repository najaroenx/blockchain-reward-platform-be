/** Shape only, from the FEAT-07 dev pack's `IssuedCode`/`IssueAccepted` schemas. */
export class IssuedCodeDto {
  couponCodeId: string;
  code: string;
}

export class IssueAcceptedResponseDto {
  batchId: string;
  couponTypeId: string;
  operationId: string;
  quantity: number;
  stepCount: number;
  codes: IssuedCodeDto[];
  warning: string;
}
