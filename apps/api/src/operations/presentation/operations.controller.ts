import { Controller, Get, Param } from '@nestjs/common';
import { OperationResponseDto } from './dto/operation-response.dto';

/**
 * Route name/shape only, from the FEAT-01 dev pack's `Operation` tag —
 * mocked response, no application/domain/infrastructure wiring yet. Kept
 * as its own module rather than under merchants/: `operation` is a
 * cross-feature concept (operation.kind already spans MERCHANT_PROVISION,
 * LISTING_CREATE, COUPON_ISSUE, ... per the ported schema), not
 * merchant-specific.
 */
@Controller('api/v1/operations')
export class OperationsController {
  @Get(':operationId')
  getOperation(
    @Param('operationId') operationId: string,
  ): OperationResponseDto {
    const mock = new OperationResponseDto();
    mock.operationId = operationId;
    mock.kind = 'MERCHANT_PROVISION';
    mock.status = 'SUBMITTED';
    mock.createdAt = new Date().toISOString();
    mock.finalizedAt = null;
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
    return mock;
  }
}
