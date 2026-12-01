import {
  ArrayMinSize,
  ArrayUnique,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

/**
 * Shape only, from the FEAT-13 (Operation Status + Webhook) dev pack's
 * `CreateEndpointRequest` schema — not wired to a real use-case yet (see
 * webhook-endpoints.controller.ts).
 */
export class CreateEndpointRequestDto {
  @Matches(/^https:\/\/.+/)
  @MaxLength(2048)
  url: string;

  @ArrayMinSize(1)
  @ArrayUnique()
  @IsString({ each: true })
  eventTypes: string[];

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(12)
  maxAttempts?: number = 6;
}
