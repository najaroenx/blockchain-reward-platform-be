import {
  MiddlewareConsumer,
  Module,
  NestModule,
  OnModuleInit,
  ValidationPipe,
} from '@nestjs/common';
import { APP_FILTER, APP_PIPE, HttpAdapterHost } from '@nestjs/core';
import * as cookieParser from 'cookie-parser';
import type { Express } from 'express';
import { AppConfigModule, ConfigService } from '@app/config';
import { LoggingModule } from '@app/logging';
import { DatabaseModule } from '@app/database';
import { AuthModule } from './auth/auth.module';
import { CouponTypeModule } from './coupon-types/coupon-type.module';
import { CouponTypesModule } from './coupon-types/coupon-types.module';
import { CouponsModule } from './coupons/coupons.module';
import { CustomersModule } from './customers/customers.module';
import { DepositsModule } from './deposits/deposits.module';
import { HealthModule } from './health/health.module';
import { IdempotencyModule } from './idempotency/idempotency.module';
import { ListingsModule } from './listings/listings.module';
import { MerchantsModule } from './merchants/merchants.module';
import { OperationsModule } from './operations/operations.module';
import { PointBalancesModule } from './point-balances/point-balances.module';
import { PointTransfersModule } from './point-transfers/point-transfers.module';
import { PointTypeModule } from './point-type/point-type.module';
import { PointTypesModule } from './point-types/point-types.module';
import { PurchasesModule } from './purchases/purchases.module';
import { WebhooksModule } from './webhooks/webhooks.module';
import { ErrorEnvelopeFilter } from './common/http/error-envelope.filter';
import { RequestIdMiddleware } from './common/http/request-id.middleware';

@Module({
  imports: [
    AppConfigModule,
    LoggingModule,
    DatabaseModule,
    HealthModule,
    ListingsModule,
    AuthModule,
    IdempotencyModule,
    CouponTypesModule,
    CouponsModule,
    CouponTypeModule,
    CustomersModule,
    DepositsModule,
    MerchantsModule,
    OperationsModule,
    PointBalancesModule,
    PointTransfersModule,
    PointTypeModule,
    PointTypesModule,
    PurchasesModule,
    WebhooksModule,
  ],
  providers: [
    { provide: APP_FILTER, useClass: ErrorEnvelopeFilter },
    // Registered here (not via app.useGlobalPipes in main.ts) so it also
    // applies to Nest apps built directly from AppModule in tests.
    {
      provide: APP_PIPE,
      useValue: new ValidationPipe({ whitelist: true, transform: true }),
    },
  ],
})
export class AppModule implements NestModule, OnModuleInit {
  constructor(
    private readonly adapterHost: HttpAdapterHost,
    private readonly config: ConfigService,
  ) {}

  onModuleInit(): void {
    const express = this.adapterHost.httpAdapter.getInstance<Express>();
    express.set('trust proxy', this.config.trustedProxyAddresses);
  }

  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(cookieParser(), RequestIdMiddleware).forRoutes('*');
  }
}
