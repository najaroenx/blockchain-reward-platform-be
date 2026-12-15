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
    required: ['adminId', 'email'],
    properties: {
      adminId: { type: 'string' },
      email: { type: 'string', format: 'email' },
    },
  })
  admin: {
    adminId: string;
    email: string;
  };
  @ApiProperty({
    type: 'object',
    required: ['address'],
    properties: { address: { type: 'string' } },
  })
  wallet: {
    address: string;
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
