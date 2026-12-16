import { ApiProperty } from '@nestjs/swagger';
import { DepositStatus, depositStatuses } from '../../domain/deposit';

export class MintViewDto {
  @ApiProperty()
  operationId: string;

  @ApiProperty()
  amountBase: string;

  @ApiProperty({ type: String, nullable: true })
  txHash: string | null;

  @ApiProperty({ type: 'integer', nullable: true })
  mintedBlock: number | null;
}

export class ReversalViewDto {
  @ApiProperty()
  amountBase: string;

  @ApiProperty({ enum: ['BURNED', 'MANUAL_REVIEW'] })
  outcome: 'BURNED' | 'MANUAL_REVIEW';

  @ApiProperty({ type: String, nullable: true })
  note: string | null;

  @ApiProperty({ format: 'date-time' })
  createdAt: string;
}

export class DepositViewResponseDto {
  @ApiProperty()
  depositId: string;

  @ApiProperty()
  amountSatang: string;

  @ApiProperty()
  amountBase: string;

  @ApiProperty({ enum: [...depositStatuses] })
  status: DepositStatus;

  @ApiProperty({ format: 'date-time' })
  createdAt: string;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  confirmedAt: string | null;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  mintedAt: string | null;

  @ApiProperty({ type: MintViewDto, nullable: true })
  mint: MintViewDto | null;

  @ApiProperty({ type: ReversalViewDto, nullable: true })
  reversal: ReversalViewDto | null;
}
