import { Controller, HttpCode, Param, Post } from '@nestjs/common';
import { DeliveryResponseDto } from './dto/delivery-response.dto';

/**
 * Route name/shape only, from the FEAT-13 dev pack's `replayDelivery` —
 * mocked response, no application/domain/infrastructure wiring yet.
 * Creates a new delivery row rather than reviving the old one (SENT/DEAD
 * rows are immutable per the dev pack's `trg_delivery_terminal_immutable`)
 * — the mock's `deliverySeq: 2` reflects that it is a new row.
 */
@Controller('api/v1/webhook-deliveries')
export class WebhookDeliveriesController {
  @Post(':deliveryId/replay')
  @HttpCode(202)
  replayDelivery(
    @Param('deliveryId') _deliveryId: string,
  ): DeliveryResponseDto {
    const mock = new DeliveryResponseDto();
    mock.deliveryId = 'wd_77ac41';
    mock.operationId = 'op_8f2a41';
    mock.eventSeq = 3;
    mock.deliverySeq = 2;
    mock.eventType = 'operation.finalized';
    mock.status = 'PENDING';
    mock.attempt = 0;
    mock.nextAttemptAt = new Date().toISOString();
    mock.sentAt = null;
    mock.deadAt = null;
    mock.attempts = [];
    return mock;
  }
}
