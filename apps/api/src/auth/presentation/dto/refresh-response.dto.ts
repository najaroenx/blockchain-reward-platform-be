import { RefreshResult } from '../../application/dto/refresh-result.dto';

export class RefreshResponseDto {
  accessToken: string;
  tokenType = 'Bearer';
  expiresIn: number;
}

export function toRefreshResponse(result: RefreshResult): RefreshResponseDto {
  const dto = new RefreshResponseDto();
  dto.accessToken = result.accessToken;
  dto.expiresIn = result.expiresIn;
  return dto;
}
