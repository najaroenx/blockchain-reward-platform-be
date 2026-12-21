import { HashPrefix, recordId } from '../../common/hash.util';
import { requireIdempotencyKey } from '../../idempotency/idempotency-request';
import { ListingStatus } from '../domain/listing.vo';
import {
  DelistListingCommand,
  DelistListingOutcome,
} from './dto/delist-listing-command.dto';

export class DelistListingUseCase {
  async execute(command: DelistListingCommand): Promise<DelistListingOutcome> {
    requireIdempotencyKey(command.idempotencyKey);
    const operationId = recordId(HashPrefix.OP);

    return {
      httpStatus: 202,
      operationId,
      body: {
        listingId: command.listingId,
        status: ListingStatus.ACTIVE,
        operationId,
        stepCount: 1,
      },
    };
  }
}
