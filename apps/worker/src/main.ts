import 'dotenv/config';
import { NestFactory } from '@nestjs/core';
import { CouponTypeBroadcaster } from './coupon-types/infrastructure/coupon-type-broadcaster';
import { EvmCouponTypeChain } from './coupon-types/infrastructure/evm-coupon-type-chain';
import {
  couponTypeCreateKind,
  prepareCouponType,
} from './coupon-types/infrastructure/prepare-coupon-type.handler';
import { WorkerSettings } from './runtime/settings';
import { WorkerModule } from './worker.module';

async function bootstrap() {
  const env = process.env;
  const settings = WorkerSettings.fromEnvironment(env);
  const chain = await EvmCouponTypeChain.connect(env);
  try {
    const handlers = new Map([
      [couponTypeCreateKind, prepareCouponType(chain)],
    ]);
    const app = await NestFactory.createApplicationContext(
      WorkerModule.register(handlers, env, [
        {
          provide: CouponTypeBroadcaster,
          useFactory: () =>
            new CouponTypeBroadcaster(settings.databaseUrl, chain),
        },
      ]),
      { abortOnError: false },
    );
    app.enableShutdownHooks();
  } catch (error: unknown) {
    chain.close();
    throw error;
  }
}

void bootstrap().catch((error: unknown) => {
  if (error instanceof Error) process.stderr.write(`${error.message}\n`);
  process.exitCode = 2;
});
