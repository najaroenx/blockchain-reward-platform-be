import { IsOptional, IsString, MaxLength } from 'class-validator';

/**
 * Shape only, from the FEAT-13 dev pack's `listDeliveries` query params
 * — not wired to a real use-case yet (see webhook-endpoints.controller.ts).
 */
export class ListDeliveriesQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(40)
  status?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  operationId?: string;
}
