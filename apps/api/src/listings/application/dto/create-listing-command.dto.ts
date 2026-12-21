import { Subject } from '../../../auth/domain/subject';
import { ListingPaymentKind, ListingStatus } from '../../domain/listing.vo';

export interface CreateListingCommand {
  readonly idempotencyKey: string | undefined;
  readonly subject: Subject;
  readonly sessionId: string;
  readonly couponTypeId: string;
  readonly unitPrice: string;
  readonly quantity: number;
  /**
   * Optional: when omitted, listing settles in THB (Seller primary sale / Vault escrow).
   * When provided, listing settles in that Point ERC-20 token (Marketer / secondary sale).
   */
  readonly pointTypeId?: string;
}

export interface CreateListingAcceptedBody {
  readonly listingId: string;
  readonly couponTypeId: string;
  readonly unitPrice: string;
  readonly quantity: number;
  readonly totalPrice: string;
  readonly paymentKind: ListingPaymentKind;
  readonly pointTypeId: string | null;
  readonly status: ListingStatus;
  readonly operationId: string;
  readonly stepCount: number;
}

export interface CreateListingOutcome {
  readonly httpStatus: number;
  readonly operationId: string;
  readonly body: CreateListingAcceptedBody;
}
