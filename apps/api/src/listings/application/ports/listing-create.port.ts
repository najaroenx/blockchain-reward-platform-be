import { ActorKind } from '../../../common/domain/enums';
import { ListingCreate, ListingSellerKind } from '../../domain/listing.vo';

export type ListingOperationActor =
  | ActorKind.MERCHANT_ADMIN
  | ActorKind.CUSTOMER;

export type ListingSellerAuth =
  | {
      readonly actor: ActorKind.MERCHANT_ADMIN;
      readonly sellerKind: ListingSellerKind.MERCHANT;
      readonly sellerId: string;
      readonly adminId: string;
      readonly sessionId: string;
    }
  | {
      readonly actor: ActorKind.CUSTOMER;
      readonly sellerKind: ListingSellerKind.CUSTOMER;
      readonly sellerId: string;
      readonly sessionId: string;
    };

export interface CreateListingWrite {
  readonly auth: ListingSellerAuth;
  readonly scope: string;
  readonly idempotencyKey: string;
  readonly fingerprint: string;
  readonly idempotencyExpiresAt: Date;
  readonly listing: ListingCreate;
  readonly operationId: string;
  readonly outboxId: string;
  readonly responseStatus: number;
  readonly responseBody: Record<string, unknown>;
}

export interface CreateListingResult {
  readonly replay: boolean;
  readonly responseStatus: number;
  readonly responseBody: Record<string, unknown>;
}

export interface ListingCreatePort {
  create(input: CreateListingWrite): Promise<CreateListingResult>;
}
