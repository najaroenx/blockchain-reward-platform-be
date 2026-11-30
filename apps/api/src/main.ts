import 'dotenv/config';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { ApiModule } from './api.module';

async function bootstrap() {
  const app = await NestFactory.create(ApiModule);
  const swaggerConfig = new DocumentBuilder()
    .setTitle('Blockchain Reward Platform API')
    .setVersion('0.0.1')
    .addBearerAuth()
    .build();
  SwaggerModule.setup(
    'docs',
    app,
    SwaggerModule.createDocument(app, swaggerConfig),
    {
      jsonDocumentUrl: 'openapi.json',
    },
  );
  app.enableShutdownHooks();
  await app.listen(process.env.port ?? 3000);
}
void bootstrap();
