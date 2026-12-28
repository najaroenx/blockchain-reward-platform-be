import { INestApplication } from '@nestjs/common';
import { DocumentBuilder, OpenAPIObject, SwaggerModule } from '@nestjs/swagger';
import { REFRESH_COOKIE } from './auth/presentation/refresh-cookie.util';

export function createOpenApiDocument(app: INestApplication): OpenAPIObject {
  const config = new DocumentBuilder()
    .setTitle('Blockchain Reward Platform API')
    .setVersion('0.0.1')
    .addBearerAuth()
    .addCookieAuth(
      REFRESH_COOKIE,
      { type: 'apiKey', in: 'cookie', name: REFRESH_COOKIE },
      REFRESH_COOKIE,
    )
    .build();
  return SwaggerModule.createDocument(app, config);
}
