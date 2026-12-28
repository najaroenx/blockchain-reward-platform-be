import { Controller, Get, Header, HttpCode, Inject } from '@nestjs/common';
import { ApiOkResponse, ApiOperation } from '@nestjs/swagger';
import { PUBLIC_JWKS, PublicJwk } from '../auth.module';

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
    description: 'Active public EC P-256 verification keys.',
  })
  getJwks(): { readonly keys: readonly PublicJwk[] } {
    return { keys: this.jwks };
  }
}
