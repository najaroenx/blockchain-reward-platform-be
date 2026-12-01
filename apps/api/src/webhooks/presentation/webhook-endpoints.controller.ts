import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { CreateEndpointRequestDto } from './dto/create-endpoint-request.dto';
import { ListDeliveriesQueryDto } from './dto/list-deliveries-query.dto';
import { ListDeliveriesResponseDto } from './dto/delivery-response.dto';
import {
  EndpointCreatedResponseDto,
  ListEndpointsResponseDto,
} from './dto/endpoint-response.dto';

/**
 * Route names/shapes only, from the FEAT-13 (Operation Status + Webhook)
 * dev pack — mocked responses, no application/domain/infrastructure
 * wiring yet.
 *
 * `createEndpoint`'s `secret` is shown once in the mock response too,
 * matching the documented one-time-reveal contract — a real
 * implementation stores only a `kms://` reference, never the raw value
 * (`trg_endpoint_no_plain_secret` per the dev pack).
 */
@Controller('api/v1/webhook-endpoints')
export class WebhookEndpointsController {
  @Get()
  listEndpoints(): ListEndpointsResponseDto {
    const mock = new ListEndpointsResponseDto();
    mock.items = [
      {
        endpointId: 'ep_8f2a41',
        url: 'https://merchant.example.com/webhooks',
        eventTypes: ['operation.finalized'],
        status: 'ACTIVE',
        maxAttempts: 6,
        createdAt: new Date().toISOString(),
      },
    ];
    return mock;
  }

  @Post()
  @HttpCode(201)
  createEndpoint(
    @Body() body: CreateEndpointRequestDto,
  ): EndpointCreatedResponseDto {
    const mock = new EndpointCreatedResponseDto();
    mock.endpointId = 'ep_8f2a41';
    mock.url = body.url;
    mock.eventTypes = body.eventTypes;
    mock.status = 'ACTIVE';
    mock.maxAttempts = body.maxAttempts ?? 6;
    mock.createdAt = new Date().toISOString();
    mock.secret = 'whsec_mock_8f2a41';
    return mock;
  }

  @Get(':endpointId/deliveries')
  listDeliveries(
    @Param('endpointId') _endpointId: string,
    @Query() query: ListDeliveriesQueryDto,
  ): ListDeliveriesResponseDto {
    const mock = new ListDeliveriesResponseDto();
    mock.items = [
      {
        deliveryId: 'wd_8f2a41',
        operationId: query.operationId ?? 'op_8f2a41',
        eventSeq: 3,
        deliverySeq: 1,
        eventType: 'operation.finalized',
        status:
          (query.status as 'PENDING' | 'IN_FLIGHT' | 'SENT' | 'DEAD') ?? 'SENT',
        attempt: 1,
        nextAttemptAt: new Date().toISOString(),
        sentAt: new Date().toISOString(),
        deadAt: null,
        attempts: [
          {
            attempt: 1,
            startedAt: new Date().toISOString(),
            finishedAt: new Date().toISOString(),
            responseStatus: 200,
            responseBody: 'OK',
            errorNote: null,
          },
        ],
      },
    ];
    return mock;
  }
}
