import 'dotenv/config';
import { NestFactory } from '@nestjs/core';
import { IndexerModule } from './indexer.module';

async function bootstrap() {
  const app = await NestFactory.create(IndexerModule.withReader(process.env), {
    abortOnError: false,
  });
  app.enableShutdownHooks();
  await app.listen(process.env.PORT ?? process.env.port ?? 3000);
}
void bootstrap().catch((error: unknown) => {
  process.stderr.write(
    error instanceof Error ? `${error.message}\n` : 'Indexer startup failed\n',
  );
  process.exitCode = 2;
});
