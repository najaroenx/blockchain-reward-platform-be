import { Module } from '@nestjs/common';
import { DepositsController } from './presentation/deposits.controller';
import { PspWebhookController } from './presentation/psp-webhook.controller';

/** Presentation-only for now — see merchants.module.ts for why. */
@Module({
  controllers: [DepositsController, PspWebhookController],
})
export class DepositsModule {}
