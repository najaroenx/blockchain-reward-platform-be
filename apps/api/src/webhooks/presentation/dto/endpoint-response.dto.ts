/** Shape only, from the FEAT-13 dev pack's `EndpointView`/`EndpointCreated` schemas. */
export class EndpointResponseDto {
  endpointId: string;
  url: string;
  eventTypes: string[];
  status: 'ACTIVE' | 'PAUSED' | 'DISABLED';
  maxAttempts: number;
  createdAt: string;
}

/** `secret` is shown this once only — the DB stores a kms:// reference, never the raw value. */
export class EndpointCreatedResponseDto extends EndpointResponseDto {
  secret: string;
}

export class ListEndpointsResponseDto {
  items: EndpointResponseDto[];
}
