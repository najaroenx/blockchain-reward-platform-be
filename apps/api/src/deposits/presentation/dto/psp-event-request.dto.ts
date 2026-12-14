import { Type } from 'class-transformer';
import {
  IsIn,
  IsNumberString,
  IsString,
  MaxLength,
  ValidateNested,
} from 'class-validator';

/**
 * Shape only, from the FEAT-12 dev pack's `PspEvent` schema — not wired
 * to a real use-case yet (see psp-webhook.controller.ts). The dev pack is
 * explicit that signature verification must run against the *raw* body
 * bytes before parsing — this DTO (post-parse) only describes the shape,
 * it cannot stand in for that check.
 */
export class PspEventDataDto {
  @IsString()
  @MaxLength(128)
  reference: string;

  @IsNumberString()
  amountSatang: string;
}

export class PspEventRequestDto {
  @IsString()
  @MaxLength(128)
  id: string;

  @IsIn(['charge.complete', 'charge.failed', 'charge.reverse'])
  type: 'charge.complete' | 'charge.failed' | 'charge.reverse';

  @ValidateNested()
  @Type(() => PspEventDataDto)
  data: PspEventDataDto;
}
