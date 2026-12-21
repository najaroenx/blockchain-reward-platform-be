import { Subject } from '../../../auth/domain/subject';
import { ListingStatus } from '../../domain/listing.vo';

export interface DelistListingCommand {
  readonly idempotencyKey: string | undefined;
  readonly subject: Subject;
  readonly sessionId: string;
  readonly listingId: string;
}

export interface DelistListingAcceptedBody {
  readonly listingId: string;
  readonly status: ListingStatus;
  readonly operationId: string;
  readonly stepCount: number;
}

export interface DelistListingOutcome {
  readonly httpStatus: number;
  readonly operationId: string;
  readonly body: DelistListingAcceptedBody;
}
