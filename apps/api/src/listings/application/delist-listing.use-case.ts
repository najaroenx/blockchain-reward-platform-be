import { ActorKind } from '../../common/domain/enums';
import { HashPrefix, recordId } from '../../common/hash.util';
import {
  prepareIdempotency,
  requireIdempotencyKey,
} from '../../idempotency/idempotency-request';
import { IdempotencyOperation } from '../../idempotency/idempotency-scope';
import {
  delistActorScope,
  LISTING_DELIST_STEPS,
  ListingStatus,
} from '../domain/listing.vo';
import {
  DelistListingAcceptedBody,
  DelistListingCommand,
  DelistListingOutcome,
} from './dto/delist-listing-command.dto';
import { ForbiddenSellerException } from './exceptions/create-listing.exceptions';
import { ListingNotFoundException } from './exceptions/listing-not-found.exception';
import {
  DelistListingAuth,
  DelistListingWrite,
  ListingDelistPort,
} from './ports/listing-delist.port';

function resolveDelistAuth(command: DelistListingCommand): DelistListingAuth {
  const { subject, sessionId } = command;
  if (subject.kind === ActorKind.MERCHANT_ADMIN && subject.merchantId) {
    return {
      actor: ActorKind.MERCHANT_ADMIN,
      scopeKind: 'merchant',
      scopeId: subject.merchantId,
      adminId: subject.id,
      sessionId,
    };
  }
  if (subject.kind === ActorKind.CUSTOMER && subject.id) {
    return {
      actor: ActorKind.CUSTOMER,
      scopeKind: 'customer',
      scopeId: subject.id,
      sessionId,
    };
  }
  if (subject.kind === ActorKind.PLATFORM_ADMIN && subject.id) {
    return {
      actor: ActorKind.PLATFORM_ADMIN,
      scopeKind: 'admin',
      scopeId: subject.id,
      sessionId,
    };
  }
  throw new ForbiddenSellerException();
}

export class DelistListingUseCase {
  constructor(private readonly repository: ListingDelistPort) {}

  async execute(command: DelistListingCommand): Promise<DelistListingOutcome> {
    const idempotencyKey = requireIdempotencyKey(command.idempotencyKey);
    const auth = resolveDelistAuth(command);

    const listingId = command.listingId?.trim() ?? '';
    if (!listingId) {
      throw new ListingNotFoundException(command.listingId ?? '');
    }

    const idempotency = prepareIdempotency({
      key: idempotencyKey,
      actor: { kind: auth.scopeKind, id: auth.scopeId },
      operation: IdempotencyOperation.DELIST_LISTING,
      payload: { listingId },
    });

    const operationId = recordId(HashPrefix.OP);
    const body: DelistListingAcceptedBody = {
      listingId,
      status: ListingStatus.ACTIVE,
      operationId,
      stepCount: LISTING_DELIST_STEPS.length,
    };

    const write: DelistListingWrite = {
      auth,
      actorScope: delistActorScope(auth.scopeKind, auth.scopeId),
      scopeKind: auth.scopeKind,
      scope: idempotency.scope,
      idempotencyKey: idempotency.idempotencyKey,
      fingerprint: idempotency.fingerprint,
      idempotencyExpiresAt: idempotency.expiresAt,
      listingId,
      operationId,
      outboxId: recordId(HashPrefix.OBX),
      responseStatus: 202,
      responseBody: { ...body },
    };

    const result = await this.repository.delist(write);
    const acceptedBody =
      result.responseBody as unknown as DelistListingAcceptedBody;

    return {
      httpStatus: result.responseStatus,
      operationId: acceptedBody.operationId ?? operationId,
      body: acceptedBody,
    };
  }
}
