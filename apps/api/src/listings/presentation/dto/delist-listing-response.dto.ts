import { ApiProperty } from '@nestjs/swagger';
import { DelistListingAcceptedBody } from '../../application/dto/delist-listing-command.dto';
import { ListingStatus } from '../../domain/listing.vo';

export class DelistListingResponseDto {
  @ApiProperty({ example: 'lst_a1b2c3d4e5f6' })
  listingId: string;

  @ApiProperty({ enum: ListingStatus, example: ListingStatus.ACTIVE })
  status: string;

  @ApiProperty({ example: 'op_1a2b3c4d5e6f' })
  operationId: string;

  @ApiProperty({ example: 1 })
  stepCount: number;

  static fromAccepted(
    body: DelistListingAcceptedBody,
  ): DelistListingResponseDto {
    const dto = new DelistListingResponseDto();
    dto.listingId = body.listingId;
    dto.status = body.status;
    dto.operationId = body.operationId;
    dto.stepCount = body.stepCount;
    return dto;
  }
}
