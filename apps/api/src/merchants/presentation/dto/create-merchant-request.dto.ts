import { ApiProperty } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsDefined,
  IsEmail,
  IsNotEmpty,
  IsString,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';

const trimText = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim().normalize('NFC') : value;

export class CreateMerchantAdminRequestDto {
  @ApiProperty({ format: 'email', maxLength: 254 })
  @Transform(trimText)
  @IsEmail()
  @MaxLength(254)
  email: string;

  @ApiProperty({ minLength: 12, maxLength: 256, writeOnly: true })
  @IsString()
  @MinLength(12)
  @MaxLength(256)
  password: string;

  @ApiProperty({ minLength: 1, maxLength: 120 })
  @Transform(trimText)
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  displayName: string;
}

export class CreateMerchantRequestDto {
  @ApiProperty({ minLength: 1, maxLength: 120 })
  @Transform(trimText)
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  name: string;

  @ApiProperty({ type: CreateMerchantAdminRequestDto })
  @IsDefined()
  @ValidateNested()
  @Type(() => CreateMerchantAdminRequestDto)
  admin: CreateMerchantAdminRequestDto;
}

export class BindMerchantRequestDto {
  @ApiProperty({ minLength: 1, maxLength: 120 })
  @Transform(trimText)
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  name: string;
}
