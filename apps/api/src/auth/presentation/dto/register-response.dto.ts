import { ApiProperty } from '@nestjs/swagger';

export class RegisterResponseDto {
  @ApiProperty({ example: 'adm_8f2a419bc012' })
  adminId: string;

  @ApiProperty({ format: 'email', example: 'owner@shop.co.th' })
  email: string;

  @ApiProperty({ example: 'เจ้าของร้าน' })
  displayName: string;

  @ApiProperty({ type: String, nullable: true, example: null })
  merchantId: string | null;

  @ApiProperty({ format: 'date-time' })
  createdAt: string;
}
