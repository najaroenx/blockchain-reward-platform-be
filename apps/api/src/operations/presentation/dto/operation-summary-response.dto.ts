import { ApiProperty } from '@nestjs/swagger';
import {
  OperationKind,
  OperationStatus,
  operationKinds,
  operationStatuses,
} from '../../domain/operation-history';

export class OperationSummaryResponseDto {
  @ApiProperty()
  readonly operationId: string;

  @ApiProperty({ enum: operationKinds })
  readonly kind: OperationKind;

  @ApiProperty({ enum: operationStatuses })
  readonly status: OperationStatus;

  @ApiProperty()
  readonly eventSeq: number;

  @ApiProperty({ format: 'date-time' })
  readonly createdAt: string;
}

export class ListOperationsResponseDto {
  @ApiProperty({ type: [OperationSummaryResponseDto] })
  readonly items: readonly OperationSummaryResponseDto[];

  @ApiProperty({ type: String, nullable: true })
  readonly nextCursor: string | null;
}
