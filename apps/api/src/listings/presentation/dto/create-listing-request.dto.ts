import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsInt,
  IsNotEmpty,
  IsNumberString,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export class CreateListingRequestDto {
  @ApiProperty({ example: 'ct_seed01', maxLength: 64 })
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  couponTypeId: string;

  @ApiProperty({
    example: '80000000000000000000',
    description: 'Positive uint256 decimal string in base units (18 decimals).',
  })
  @IsNumberString()
  @MaxLength(78)
  unitPrice: string;

  @ApiProperty({ example: 2, minimum: 1, maximum: 500 })
  @IsInt()
  @Min(1)
  @Max(500)
  quantity: number;

  /**
   * Optional: omit for Seller primary THB listings (Vault-escrowed);
   * set to a LIVE `point_type.id` for Marketer / secondary Point listings.
   */
  @ApiPropertyOptional({
    example: 'pt_seed01',
    description:
      'Omit for THB settlement; set to a LIVE pointTypeId for Point ERC-20 settlement.',
  })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  pointTypeId?: string;
}
