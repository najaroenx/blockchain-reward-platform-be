import { Module } from '@nestjs/common';
import { WebhookDeliveriesController } from './presentation/webhook-deliveries.controller';
import { WebhookEndpointsController } from './presentation/webhook-endpoints.controller';

/** Presentation-only for now — see merchants.module.ts for why. */
@Module({
  controllers: [WebhookEndpointsController, WebhookDeliveriesController],
})
export class WebhooksModule {}
