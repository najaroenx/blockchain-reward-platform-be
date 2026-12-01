import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsNumberString,
  IsOptional,
  IsString,
  MaxLength,
  ValidateNested,
} from 'class-validator';

/**
 * Shape only, from the FEAT-05 (Transfer Point) dev pack's
 * `TransferRequest`/`Recipient` schemas — not wired to a real use-case
 * yet (see point-transfers.controller.ts).
 */
export class RecipientDto {
  @IsString()
  @MaxLength(64)
  customerId: string;

  @IsNumberString()
  @MaxLength(78)
  amount: string;
}

export class TransferRequestDto {
  @IsString()
  @MaxLength(64)
  pointTypeId: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(1000)
  @ValidateNested({ each: true })
  @Type(() => RecipientDto)
  recipients: RecipientDto[];

  @IsOptional()
  @IsString()
  @MaxLength(200)
  note?: string | null;
}
