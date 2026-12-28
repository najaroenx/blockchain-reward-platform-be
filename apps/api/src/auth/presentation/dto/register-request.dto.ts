import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsEmail,
  IsNotEmpty,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';

const trimText = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.normalize('NFC').trim() : value;

export class RegisterRequestDto {
  @ApiProperty({
    format: 'email',
    example: 'owner@shop.co.th',
    maxLength: 254,
  })
  @Transform(trimText)
  @IsString()
  @IsEmail()
  @MaxLength(254)
  email: string;

  @ApiProperty({
    format: 'password',
    writeOnly: true,
    example: 'correct-horse-battery-staple',
    minLength: 12,
    maxLength: 256,
  })
  @IsString()
  @MinLength(12)
  @MaxLength(256)
  password: string;

  @ApiProperty({
    example: 'เจ้าของร้าน',
    minLength: 1,
    maxLength: 120,
  })
  @Transform(trimText)
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  displayName: string;
}
