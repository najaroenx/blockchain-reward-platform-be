import { ApiProperty } from '@nestjs/swagger';
import { CreateListingAcceptedBody } from '../../application/dto/create-listing-command.dto';
import { ListingPaymentKind, ListingStatus } from '../../domain/listing.vo';

export class CreateListingResponseDto {
  @ApiProperty({ example: 'lst_8f2a41b9c0d1' })
  listingId: string;

  @ApiProperty({ example: 'ct_seed01' })
  couponTypeId: string;

  @ApiProperty({ example: '80000000000000000000' })
  unitPrice: string;

  @ApiProperty({ example: 2 })
  quantity: number;

  @ApiProperty({ example: '160000000000000000000' })
  totalPrice: string;

  @ApiProperty({ enum: ListingPaymentKind, example: ListingPaymentKind.THB })
  paymentKind: ListingPaymentKind;

  @ApiProperty({ type: String, nullable: true, example: null })
  pointTypeId: string | null;

  @ApiProperty({ enum: ListingStatus, example: ListingStatus.PENDING })
  status: ListingStatus;

  @ApiProperty({ example: 'op_8f2a41b9c0d1' })
  operationId: string;

  @ApiProperty({ example: 2 })
  stepCount: number;

  static fromAccepted(
    accepted: CreateListingAcceptedBody,
  ): CreateListingResponseDto {
    const dto = new CreateListingResponseDto();
    dto.listingId = accepted.listingId;
    dto.couponTypeId = accepted.couponTypeId;
    dto.unitPrice = accepted.unitPrice;
    dto.quantity = accepted.quantity;
    dto.totalPrice = accepted.totalPrice;
    dto.paymentKind = accepted.paymentKind;
    dto.pointTypeId = accepted.pointTypeId;
    dto.status = accepted.status;
    dto.operationId = accepted.operationId;
    dto.stepCount = accepted.stepCount;
    return dto;
  }
}
