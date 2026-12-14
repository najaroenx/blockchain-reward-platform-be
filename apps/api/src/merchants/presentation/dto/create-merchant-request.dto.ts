import { Type } from 'class-transformer';
import {
  IsEmail,
  IsString,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';

/**
 * Shape only, from the FEAT-01 dev pack's `CreateMerchantRequest` schema —
 * not wired to a real use-case yet (see merchants.controller.ts).
 */
export class CreateMerchantAdminRequestDto {
  @IsEmail()
  @MaxLength(254)
  email: string;

  @IsString()
  @MinLength(12)
  @MaxLength(256)
  password: string;

  @IsString()
  @MaxLength(120)
  displayName: string;
}

export class CreateMerchantRequestDto {
  @IsString()
  @MaxLength(120)
  name: string;

  @ValidateNested()
  @Type(() => CreateMerchantAdminRequestDto)
  admin: CreateMerchantAdminRequestDto;
}
