import { ApiProperty } from '@nestjs/swagger';
import { DEFAULT_AUTH_ACCESS_TOKEN_TTL_SECONDS } from '@app/config';
import { RefreshResult } from '../../application/dto/refresh-result.dto';

export class RefreshResponseDto {
  @ApiProperty({ description: 'Signed access token.' })
  accessToken: string;

  @ApiProperty({ enum: ['Bearer'] })
  tokenType = 'Bearer';

  @ApiProperty({
    description: 'Access token lifetime in seconds.',
    example: DEFAULT_AUTH_ACCESS_TOKEN_TTL_SECONDS,
  })
  expiresIn: number;
}

export function toRefreshResponse(result: RefreshResult): RefreshResponseDto {
  const dto = new RefreshResponseDto();
  dto.accessToken = result.accessToken;
  dto.expiresIn = result.expiresIn;
  return dto;
}
