import { ApiProperty } from '@nestjs/swagger';
import { MerchantStatus } from '../../domain/merchant';

export class MerchantResponseDto {
  @ApiProperty()
  merchantId: string;

  @ApiProperty()
  name: string;

  @ApiProperty({ enum: ['PENDING', 'ACTIVE', 'SUSPENDED', 'CLOSED'] })
  status: MerchantStatus;

  @ApiProperty({ format: 'date-time' })
  createdAt: string;

  @ApiProperty({ type: 'string', format: 'date-time', nullable: true })
  activatedAt: string | null;

  @ApiProperty({
    type: 'object',
    required: ['address', 'ready'],
    properties: {
      address: { type: 'string' },
      ready: { type: 'boolean' },
    },
  })
  wallet: {
    address: string;
    ready: boolean;
  };
}
