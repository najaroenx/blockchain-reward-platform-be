import { Body, Controller, HttpCode, Post } from '@nestjs/common';
import { TransferAcceptedResponseDto } from './dto/transfer-accepted-response.dto';
import { TransferRequestDto } from './dto/transfer-request.dto';

/**
 * Route name/shape only, from the FEAT-05 (Transfer Point) dev pack —
 * mocked response, no application/domain/infrastructure wiring yet.
 * Contract verification (the dev pack's `batchTransfer`, one tx per 100
 * recipients) is deferred to when this is actually implemented, not this
 * scaffolding pass.
 */
@Controller('api/v1/point-transfers')
export class PointTransfersController {
  @Post()
  @HttpCode(202)
  transferPoints(
    @Body() body: TransferRequestDto,
  ): TransferAcceptedResponseDto {
    const totalAmount = body.recipients
      .reduce((sum, r) => sum + BigInt(r.amount), 0n)
      .toString();

    const mock = new TransferAcceptedResponseDto();
    mock.operationId = 'op_8f2a41';
    mock.status = 'PENDING';
    mock.pointTypeId = body.pointTypeId;
    mock.recipientCount = body.recipients.length;
    mock.totalAmount = totalAmount;
    mock.stepCount = Math.ceil(body.recipients.length / 100);
    mock.reservedUntilFinal = true;
    return mock;
  }
}
