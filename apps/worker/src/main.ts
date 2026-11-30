import { NestFactory } from '@nestjs/core';
import { WorkerModule } from './worker.module';

async function bootstrap() {
  const app = await NestFactory.createApplicationContext(
    WorkerModule.register(new Map()),
    { abortOnError: false },
  );
  app.enableShutdownHooks();
}

void bootstrap().catch((error: unknown) => {
  if (error instanceof Error) process.stderr.write(`${error.message}\n`);
  process.exitCode = 2;
});
