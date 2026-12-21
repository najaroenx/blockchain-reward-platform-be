import { ApiProperty } from '@nestjs/swagger';

export class DepositCreatedResponseDto {
  @ApiProperty({ example: 'dep_example' })
  depositId: string;

  @ApiProperty({ example: '100.50', description: 'Amount in THB' })
  amount: string;

  @ApiProperty({ example: '100500000000000000000' })
  amountBase: string;

  @ApiProperty({ example: 'mch_example' })
  merchantId: string;

  @ApiProperty({ enum: ['CONFIRMED'] })
  status: 'CONFIRMED';

  @ApiProperty({ format: 'date-time' })
  confirmedAt: string;
}
