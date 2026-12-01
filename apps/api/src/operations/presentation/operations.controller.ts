import { Controller, Get, Header, Param, Query } from '@nestjs/common';
import { ListOperationsQueryDto } from './dto/list-operations-query.dto';
import { ListOperationsResponseDto } from './dto/operation-summary-response.dto';
import { OperationResponseDto } from './dto/operation-response.dto';

/**
 * Route names/shapes only, from the dev packs' `Operation` tag (richest
 * in FEAT-13) — mocked responses, no application/domain/infrastructure
 * wiring yet. Kept as its own module rather than under merchants/:
 * `operation` is a cross-feature concept (operation.kind already spans
 * MERCHANT_PROVISION, LISTING_CREATE, COUPON_ISSUE, ... per the ported
 * schema), not merchant-specific.
 *
 * FEAT-13's `If-None-Match`/304 conditional-GET behavior and the
 * status-dependent `Retry-After` value are real request/response
 * contract, not implemented here — this mock always returns 200 with a
 * fixed ETag/Retry-After.
 */
@Controller('api/v1/operations')
export class OperationsController {
  @Get(':operationId')
  @Header('ETag', '"3"')
  @Header('Retry-After', '5')
  getOperation(
    @Param('operationId') operationId: string,
  ): OperationResponseDto {
    const mock = new OperationResponseDto();
    mock.operationId = operationId;
    mock.kind = 'MERCHANT_PROVISION';
    mock.status = 'SUBMITTED';
    mock.eventSeq = 3;
    mock.createdAt = new Date().toISOString();
    mock.finalizedAt = null;
    mock.terminal = false;
    mock.errorNote = null;
    mock.steps = [
      {
        index: 1,
        name: 'whitelistMerchant',
        status: 'FINALIZED',
        txHash:
          '0xaa00000000000000000000000000000000000000000000000000000000000001',
        nonce: 41,
      },
      {
        index: 2,
        name: 'setApprovalForAll',
        status: 'SUBMITTED',
        txHash:
          '0xbb00000000000000000000000000000000000000000000000000000000000002',
        nonce: 42,
      },
    ];
    mock.events = [
      {
        seq: 1,
        fromStatus: null,
        toStatus: 'PENDING',
        actor: 'SYSTEM',
        txHash: null,
        createdAt: mock.createdAt,
      },
      {
        seq: 2,
        fromStatus: 'PENDING',
        toStatus: 'SUBMITTED',
        actor: 'SYSTEM',
        txHash: mock.steps[0].txHash,
        createdAt: mock.createdAt,
      },
      {
        seq: 3,
        fromStatus: 'SUBMITTED',
        toStatus: 'SUBMITTED',
        actor: 'SYSTEM',
        txHash: mock.steps[1].txHash,
        createdAt: mock.createdAt,
      },
    ];
    return mock;
  }

  @Get()
  listOperations(
    @Query() query: ListOperationsQueryDto,
  ): ListOperationsResponseDto {
    const mock = new ListOperationsResponseDto();
    mock.items = [
      {
        operationId: 'op_8f2a41',
        kind: query.kind ?? 'MERCHANT_PROVISION',
        status: query.status ?? 'SUBMITTED',
        eventSeq: 3,
        createdAt: new Date().toISOString(),
      },
    ];
    mock.nextCursor = null;
    return mock;
  }
}
