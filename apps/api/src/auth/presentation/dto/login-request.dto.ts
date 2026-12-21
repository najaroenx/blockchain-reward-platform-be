import { IsString, MaxLength, MinLength } from 'class-validator';
import { ApiProperty, PickType } from '@nestjs/swagger';

const EMAIL_MAX_LENGTH = 254;
const PASSWORD_MIN_LENGTH = 1;
const PASSWORD_MAX_LENGTH = 256;

/**
 * No @IsEmail() here on purpose — legacy-python's LoginRequest is a plain
 * str field too. Validating email *format* before the lockout/credential
 * check would open a new, differently-shaped rejection path and leak that
 * the format is checked before the identical-timing unknown-email/
 * wrong-password path (see AuthService.login's DUMMY_PASSWORD_HASH comment).
 */
export class LoginRequestDto {
  @ApiProperty({ example: 'owner@shop.example', maxLength: EMAIL_MAX_LENGTH })
  @IsString()
  @MaxLength(EMAIL_MAX_LENGTH)
  email: string;

  @ApiProperty({
    format: 'password',
    writeOnly: true,
    example: 'correct-horse-battery-staple',
    minLength: PASSWORD_MIN_LENGTH,
    maxLength: PASSWORD_MAX_LENGTH,
  })
  @IsString()
  @MinLength(PASSWORD_MIN_LENGTH)
  @MaxLength(PASSWORD_MAX_LENGTH)
  password: string;
}

export class PlatformLoginRequestDto extends PickType(LoginRequestDto, [
  'password',
] as const) {
  @ApiProperty({ example: 'loyalty' })
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  username: string;
}
