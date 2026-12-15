import { ApiProperty } from '@nestjs/swagger';
import {
  OperationActor,
  OperationStatus,
  operationStatuses,
} from '../../domain/operation-history';
import { OperationSummaryResponseDto } from './operation-summary-response.dto';

export class OperationStepResponseDto {
  @ApiProperty()
  readonly index: number;

  @ApiProperty()
  readonly name: string;

  @ApiProperty({
    enum: operationStatuses.filter((status) => status !== 'MANUAL_REVIEW'),
  })
  readonly status: Exclude<OperationStatus, 'MANUAL_REVIEW'>;

  @ApiProperty({ type: String, nullable: true })
  readonly txHash: string | null;

  @ApiProperty({ type: Number, nullable: true })
  readonly nonce: number | null;
}

export class OperationEventResponseDto {
  @ApiProperty()
  readonly seq: number;

  @ApiProperty({ enum: operationStatuses, nullable: true })
  readonly fromStatus: OperationStatus | null;

  @ApiProperty({ enum: operationStatuses })
  readonly toStatus: OperationStatus;

  @ApiProperty({
    enum: ['SYSTEM', 'MERCHANT_ADMIN', 'CUSTOMER', 'PLATFORM_ADMIN'],
  })
  readonly actor: OperationActor;

  @ApiProperty({ type: String, nullable: true })
  readonly txHash: string | null;

  @ApiProperty({ format: 'date-time' })
  readonly createdAt: string;
}

export class OperationResponseDto extends OperationSummaryResponseDto {
  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  readonly finalizedAt: string | null;

  @ApiProperty()
  readonly terminal: boolean;

  @ApiProperty({ type: String, nullable: true })
  readonly errorNote: string | null;

  @ApiProperty({ type: [OperationStepResponseDto] })
  readonly steps: readonly OperationStepResponseDto[];

  @ApiProperty({ type: [OperationEventResponseDto] })
  readonly events: readonly OperationEventResponseDto[];
}
