import { Controller, Get, Header, HttpCode, Inject } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { PUBLIC_JWKS, PublicJwk } from '../application/ports/public-jwks.port';
import { JwksResponseDto } from './dto/jwks-response.dto';

@ApiTags('Auth')
@Controller('.well-known')
export class JwksController {
  constructor(
    @Inject(PUBLIC_JWKS) private readonly jwks: readonly PublicJwk[],
  ) {}

  @Get('jwks.json')
  @HttpCode(200)
  @Header('Cache-Control', 'public, max-age=60')
  @ApiOperation({
    summary: 'Return public JSON Web Key Set for access token verification',
    security: [],
  })
  @ApiOkResponse({
    description:
      'Every public EC P-256 key this API accepts, including keys being rotated in or out.',
    type: JwksResponseDto,
    headers: {
      'Cache-Control': {
        description: 'Always `public, max-age=60`.',
        schema: { type: 'string' },
      },
    },
  })
  getJwks(): JwksResponseDto {
    return { keys: this.jwks };
  }
}
