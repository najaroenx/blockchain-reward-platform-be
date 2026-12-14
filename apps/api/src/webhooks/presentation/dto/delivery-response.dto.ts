/** Shape only, from the FEAT-13 dev pack's `DeliveryAttemptView`/`DeliveryView` schemas. */
export class DeliveryAttemptResponseDto {
  attempt: number;
  startedAt: string;
  finishedAt: string;
  responseStatus: number | null;
  responseBody: string | null;
  errorNote: string | null;
}

export class DeliveryResponseDto {
  deliveryId: string;
  operationId: string;
  eventSeq: number;
  deliverySeq: number;
  eventType: string;
  status: 'PENDING' | 'IN_FLIGHT' | 'SENT' | 'DEAD';
  attempt: number;
  nextAttemptAt: string;
  sentAt: string | null;
  deadAt: string | null;
  attempts: DeliveryAttemptResponseDto[];
}

export class ListDeliveriesResponseDto {
  items: DeliveryResponseDto[];
}
