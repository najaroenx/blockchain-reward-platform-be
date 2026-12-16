import { ApiProperty } from '@nestjs/swagger';

export class DepositCreatedResponseDto {
  @ApiProperty({ example: 'dep_example' })
  depositId: string;

  @ApiProperty({ example: '10050' })
  amountSatang: string;

  @ApiProperty({ example: '100500000000000000000' })
  amountBase: string;

  @ApiProperty({ enum: ['PENDING_PAYMENT', 'CONFIRMED'] })
  status: 'PENDING_PAYMENT' | 'CONFIRMED';

  @ApiProperty({
    format: 'uri',
    type: String,
    nullable: true,
    description:
      'Checkout URL for pending payments. Confirmed mock payments return null.',
  })
  paymentUrl: string | null;

  @ApiProperty({ format: 'date-time' })
  expiresAt: string;
}
