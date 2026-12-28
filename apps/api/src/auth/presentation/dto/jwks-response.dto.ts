import { ApiProperty } from '@nestjs/swagger';
import { PublicJwk } from '../../application/ports/public-jwks.port';

export class PublicJwkDto implements PublicJwk {
  @ApiProperty({
    description: 'RFC 7638 SHA-256 thumbprint of the public key.',
    pattern: '^[A-Za-z0-9_-]{43}$',
  })
  readonly kid: string;

  @ApiProperty({ enum: ['EC'] })
  readonly kty: 'EC';

  @ApiProperty({ enum: ['P-256'] })
  readonly crv: 'P-256';

  @ApiProperty({ enum: ['ES256'] })
  readonly alg: 'ES256';

  @ApiProperty({ enum: ['sig'] })
  readonly use: 'sig';

  @ApiProperty({ description: 'Base64url X coordinate.' })
  readonly x: string;

  @ApiProperty({ description: 'Base64url Y coordinate.' })
  readonly y: string;
}

export class JwksResponseDto {
  @ApiProperty({ type: [PublicJwkDto] })
  readonly keys: readonly PublicJwkDto[];
}
