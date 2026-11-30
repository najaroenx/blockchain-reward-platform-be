import { LoginResult } from '../../application/dto/login-result.dto';

export class SubjectResponseDto {
  kind: string;
  id: string;
  merchantId: string | null;
  merchantStatus: string | null;
}

export class LoginResponseDto {
  accessToken: string;
  tokenType = 'Bearer';
  expiresIn: number;
  subject: SubjectResponseDto;
}

export function toLoginResponse(result: LoginResult): LoginResponseDto {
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
