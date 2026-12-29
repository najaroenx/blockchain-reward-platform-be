import { ApiProperty } from '@nestjs/swagger';

export class CreateMerchantResponseDto {
  @ApiProperty()
  merchantId: string;
  @ApiProperty()
  name: string;
  @ApiProperty({ enum: ['PENDING'] })
  status: 'PENDING';
  @ApiProperty({ format: 'date-time' })
  createdAt: string;
  @ApiProperty({
    type: 'object',
    required: ['adminId'],
    properties: {
      adminId: { type: 'string' },
    },
  })
  admin: {
    adminId: string;
  };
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
  @ApiProperty({
    type: 'object',
    required: ['operationId', 'status'],
    properties: {
      operationId: { type: 'string' },
      status: { type: 'string', enum: ['PENDING'] },
    },
  })
  provisioning: {
    operationId: string;
    status: 'PENDING';
  };
}
