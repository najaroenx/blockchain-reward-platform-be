import { ApiProperty } from '@nestjs/swagger';

export class DepositCreatedResponseDto {
  @ApiProperty({ example: 'dep_example' })
  depositId: string;

  @ApiProperty({ example: '10050' })
  amountSatang: string;

  @ApiProperty({ example: '100500000000000000000' })
  amountBase: string;

  @ApiProperty({ enum: ['PENDING_PAYMENT'] })
  status: 'PENDING_PAYMENT';

  @ApiProperty({
    format: 'uri',
    example: 'https://payments.invalid/deposits/example',
  })
  paymentUrl: string;

  @ApiProperty({ format: 'date-time' })
  expiresAt: string;
}
