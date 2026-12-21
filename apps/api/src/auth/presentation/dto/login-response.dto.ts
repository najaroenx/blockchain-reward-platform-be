import { ApiProperty } from '@nestjs/swagger';
import { DEFAULT_AUTH_ACCESS_TOKEN_TTL_SECONDS } from '@app/config';
import { LoginResult } from '../../application/dto/login-result.dto';

export class SubjectResponseDto {
  @ApiProperty({ enum: ['MERCHANT_ADMIN', 'PLATFORM_ADMIN'] })
  kind: string;

  @ApiProperty({ example: 'adm_19bd' })
  id: string;

  @ApiProperty({ type: String, nullable: true, example: 'mch_8f2a41' })
  merchantId: string | null;

  @ApiProperty({ type: String, nullable: true, example: 'ACTIVE' })
  merchantStatus: string | null;
}

export class LoginResponseDto {
  @ApiProperty({ description: 'Signed access token.' })
  accessToken: string;

  @ApiProperty({ enum: ['Bearer'] })
  tokenType = 'Bearer';

  @ApiProperty({
    description: 'Access token lifetime in seconds.',
    example: DEFAULT_AUTH_ACCESS_TOKEN_TTL_SECONDS,
  })
  expiresIn: number;

  @ApiProperty({ type: SubjectResponseDto })
  subject: SubjectResponseDto;
}

class LoginErrorDto {
  @ApiProperty()
  code: string;

  @ApiProperty()
  message: string;

  @ApiProperty()
  requestId: string;
}

export class LoginErrorResponseDto {
  @ApiProperty({ type: LoginErrorDto })
  error: LoginErrorDto;
}

export function toLoginResponse(
  result: Pick<LoginResult, 'accessToken' | 'expiresIn' | 'subject'> & {
    merchantStatus: string | null;
  },
): LoginResponseDto {
  const dto = new LoginResponseDto();
  dto.accessToken = result.accessToken;
  dto.expiresIn = result.expiresIn;
  dto.subject = {
    kind: result.subject.kind,
    id: result.subject.id,
    merchantId: result.subject.merchantId ?? null,
    merchantStatus: result.merchantStatus,
  };
  return dto;
}
