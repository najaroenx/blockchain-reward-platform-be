import { ActorKind } from '../../../common/domain/enums';
import { DelistActorScopeKind } from '../../domain/listing.vo';

export type DelistListingAuth =
  | {
      readonly actor: ActorKind.MERCHANT_ADMIN;
      readonly scopeKind: 'merchant';
      readonly scopeId: string;
      readonly adminId: string;
      readonly sessionId: string;
    }
  | {
      readonly actor: ActorKind.CUSTOMER;
      readonly scopeKind: 'customer';
      readonly scopeId: string;
      readonly sessionId: string;
    }
  | {
      readonly actor: ActorKind.PLATFORM_ADMIN;
      readonly scopeKind: 'admin';
      readonly scopeId: string;
      readonly sessionId: string;
    };

export interface DelistListingWrite {
  readonly auth: DelistListingAuth;
  readonly actorScope: string;
  readonly scopeKind: DelistActorScopeKind;
  readonly scope: string;
  readonly idempotencyKey: string;
  readonly fingerprint: string;
  readonly idempotencyExpiresAt: Date;
  readonly listingId: string;
  readonly operationId: string;
  readonly outboxId: string;
  readonly responseStatus: number;
  readonly responseBody: Record<string, unknown>;
}

export interface DelistListingResult {
  readonly replay: boolean;
  readonly responseStatus: number;
  readonly responseBody: Record<string, unknown>;
}

export interface ListingDelistPort {
  delist(input: DelistListingWrite): Promise<DelistListingResult>;
}
