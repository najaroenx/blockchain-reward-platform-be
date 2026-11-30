import { IsString, MaxLength, MinLength } from 'class-validator';

/**
 * No @IsEmail() here on purpose — legacy-python's LoginRequest is a plain
 * str field too. Validating email *format* before the lockout/credential
 * check would open a new, differently-shaped rejection path and leak that
 * the format is checked before the identical-timing unknown-email/
 * wrong-password path (see AuthService.login's DUMMY_PASSWORD_HASH comment).
 */
export class LoginRequestDto {
  @IsString()
  @MaxLength(254)
  email: string;

  @IsString()
  @MinLength(1)
  @MaxLength(256)
  password: string;
}
