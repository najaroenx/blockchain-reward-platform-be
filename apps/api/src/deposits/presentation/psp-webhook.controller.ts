import {
  Body,
  Controller,
  Headers,
  HttpCode,
  Param,
  Post,
} from '@nestjs/common';
import { PspEventRequestDto } from './dto/psp-event-request.dto';
import { WebhookAckResponseDto } from './dto/webhook-ack-response.dto';

/**
 * Route name/shape only, from the FEAT-12 dev pack's `receivePspWebhook`
 * — mocked response, no application/domain/infrastructure wiring yet.
 *
 * The dev pack is explicit about an ordering requirement this mock does
 * not implement: the raw request body must be read and HMAC-verified
 * *before* JSON parsing (parse-then-reserialize would hash different
 * bytes than the provider signed) — Nest's default body parser already
 * parses to `@Body()` before a handler runs, so the real implementation
 * needs a raw-body middleware/interceptor ahead of this, not validation
 * inside the handler. `@Headers('x-signature')` is accepted here only to
 * match the documented parameter shape.
 */
@Controller('api/v1/webhooks/psp')
export class PspWebhookController {
  @Post(':provider')
  @HttpCode(200)
  receivePspWebhook(
    @Param('provider') _provider: 'omise' | 'scb' | 'kbank',
    @Headers('x-signature') _signature: string,
    @Body() _body: PspEventRequestDto,
  ): WebhookAckResponseDto {
    const mock = new WebhookAckResponseDto();
    mock.received = true;
    mock.duplicate = false;
    return mock;
  }
}
