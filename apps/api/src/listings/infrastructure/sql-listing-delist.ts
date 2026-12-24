import { Injectable } from '@nestjs/common';
import {
  OperationEntity,
  OperationStepEntity,
  OutboxEntity,
} from '@app/database';
import { EntityManager, QueryFailedError } from 'typeorm';
import { AdminSessionAuthorizer } from '../../auth/infrastructure/admin-session-authorizer';
import {
  AccountStatus,
  ActorKind,
  OperationKind,
  OperationStatus,
  OutboxTopic,
  WalletStatus,
} from '../../common/domain/enums';
import { IdempotencyService } from '../../idempotency/idempotency.service';
import {
  ForbiddenSellerException,
  SellerNotActiveException,
  SellerWalletNotReadyException,
} from '../application/exceptions/create-listing.exceptions';
import {
  ListingBusyException,
  ListingNotActiveException,
} from '../application/exceptions/delist-listing.exceptions';
import { ListingNotFoundException } from '../application/exceptions/listing-not-found.exception';
import {
  DelistListingAuth,
  DelistListingResult,
  DelistListingWrite,
  ListingDelistPort,
} from '../application/ports/listing-delist.port';
import { LISTING_DELIST_STEPS, ListingStatus } from '../domain/listing.vo';

const ZERO_ADDRESS = '0x' + '0'.repeat(40);

interface DriverErrorShape {
  code?: string;
  constraint?: string;
  message?: string;
}

interface ListingDelistRow {
  seller_kind: string;
  seller_id: string;
  status: string;
  contract_address: string | null;
  chain_listing_id: string | null;
  wallet_address: string | null;
  wallet_status: string | null;
}

function mapDelistDatabaseError(error: unknown, listingId: string): unknown {
  if (!(error instanceof QueryFailedError)) {
    return error;
  }
  const driver = (error.driverError ?? {}) as DriverErrorShape;
  const message = driver.message ?? error.message ?? '';

  if (driver.code === '23505' && driver.constraint === 'uq_listing_inflight') {
    return new ListingBusyException();
  }
  if (
    driver.code === '23514' &&
    driver.constraint === 'trg_delist_admissible'
  ) {
    if (
      message.includes('not found') ||
      message.includes('does not belong to')
    ) {
      return new ListingNotFoundException(listingId);
    }
    if (message.includes('only an ACTIVE listing can be delisted')) {
      return new ListingNotActiveException();
    }
    return new ListingNotFoundException(listingId);
  }
  return error;
}

@Injectable()
export class SqlListingDelist implements ListingDelistPort {
  constructor(
    private readonly idempotency: IdempotencyService,
    private readonly adminSessions: AdminSessionAuthorizer,
  ) {}

  async delist(input: DelistListingWrite): Promise<DelistListingResult> {
    try {
      return await this.idempotency.execute(
        {
          scope: input.scope,
          key: input.idempotencyKey,
          fingerprint: input.fingerprint,
          expiresAt: input.idempotencyExpiresAt,
          authorize: (manager) => this.authorizeCaller(manager, input.auth),
        },
        async (manager) => {
          await this.insertDelistGraph(manager, input);
          return {
            operationId: input.operationId,
            responseStatus: input.responseStatus,
            responseBody: input.responseBody,
          };
        },
      );
    } catch (error: unknown) {
      throw mapDelistDatabaseError(error, input.listingId);
    }
  }

  private async authorizeCaller(
    manager: EntityManager,
    auth: DelistListingAuth,
  ): Promise<void> {
    if (auth.actor === ActorKind.PLATFORM_ADMIN) {
      await this.adminSessions.requirePlatformAdmin(manager, {
        subject: { kind: ActorKind.PLATFORM_ADMIN, id: auth.scopeId },
        sessionId: auth.sessionId,
      });
      return;
    }

    if (auth.actor === ActorKind.MERCHANT_ADMIN) {
      const rows = await manager.query<Array<{ status: string }>>(
        `SELECT m.status
           FROM merchant m
           JOIN merchant_admin a ON a.merchant_id = m.id
           JOIN auth_session s ON s.merchant_admin_id = a.id
          WHERE m.id = $1 AND a.id = $2 AND s.id = $3
            AND a.disabled_at IS NULL
            AND s.subject_kind = $4
            AND s.revoked_at IS NULL AND s.expires_at > clock_timestamp()
          FOR SHARE OF m, a, s`,
        [auth.scopeId, auth.adminId, auth.sessionId, ActorKind.MERCHANT_ADMIN],
      );
      if (rows.length === 0) {
        throw new ForbiddenSellerException();
      }
      if (rows[0].status !== AccountStatus.ACTIVE) {
        throw new SellerNotActiveException();
      }
      return;
    }

    const rows = await manager.query<Array<{ status: string }>>(
      `SELECT c.status
         FROM customer c
         JOIN auth_session s ON s.customer_id = c.id
        WHERE c.id = $1 AND s.id = $2
          AND c.disabled_at IS NULL
          AND s.subject_kind = $3
          AND s.revoked_at IS NULL AND s.expires_at > clock_timestamp()
        FOR SHARE OF c, s`,
      [auth.scopeId, auth.sessionId, ActorKind.CUSTOMER],
    );
    if (rows.length === 0) {
      throw new ForbiddenSellerException();
    }
    if (rows[0].status !== AccountStatus.ACTIVE) {
      throw new SellerNotActiveException();
    }
  }

  private async insertDelistGraph(
    manager: EntityManager,
    input: DelistListingWrite,
  ): Promise<void> {
    const rows = await manager.query<ListingDelistRow[]>(
      `SELECT l.seller_kind,
              l.seller_id,
              l.status,
              lc.contract_address,
              lc.chain_listing_id,
              w.address AS wallet_address,
              w.status AS wallet_status
         FROM listing l
         LEFT JOIN listing_chain lc ON lc.listing_id = l.id
         LEFT JOIN wallet w
           ON w.owner_kind = l.seller_kind AND w.owner_id = l.seller_id
        WHERE l.id = $1
        FOR SHARE OF l`,
      [input.listingId],
    );

    const row = rows[0];
    const authorizedOnRow =
      row &&
      (input.auth.actor === ActorKind.PLATFORM_ADMIN ||
        (input.auth.scopeKind.toUpperCase() === row.seller_kind &&
          input.auth.scopeId === row.seller_id));

    let payload: Record<string, unknown> = { listingId: input.listingId };
    if (authorizedOnRow && row.status === ListingStatus.ACTIVE) {
      if (
        row.wallet_status !== WalletStatus.LIVE ||
        !row.wallet_address ||
        !/^0x[0-9a-fA-F]{40}$/.test(row.wallet_address) ||
        row.wallet_address.toLowerCase() === ZERO_ADDRESS
      ) {
        throw new SellerWalletNotReadyException();
      }
      payload = {
        listingId: input.listingId,
        sellerKind: row.seller_kind,
        sellerId: row.seller_id,
        sellerWalletAddress: row.wallet_address,
        marketplaceAddress: row.contract_address,
        chainListingId: row.chain_listing_id,
      };
    }

    const metadata =
      input.auth.actor === ActorKind.PLATFORM_ADMIN
        ? JSON.stringify({ by: input.auth.scopeId })
        : '';

    await manager.query(
      `SELECT set_config('app.operation_actor', $1, true),
              set_config('app.operation_event_metadata', $2, true)`,
      [input.auth.actor, metadata],
    );

    // trg_delist_admissible and uq_listing_inflight enforce existence, ownership, ACTIVE status, and concurrency.
    await manager.insert(OperationEntity, {
      id: input.operationId,
      actorScope: input.actorScope,
      kind: OperationKind.LISTING_DELETE,
      status: OperationStatus.PENDING,
      subjectId: input.listingId,
      payload,
      errorNote: null,
      finalizedAt: null,
    });

    await manager.query(
      `SELECT set_config('app.operation_actor', '', true),
              set_config('app.operation_event_metadata', '', true)`,
    );

    await manager.insert(OperationStepEntity, {
      id: `${input.operationId}_s1`,
      operationId: input.operationId,
      stepIndex: 1,
      name: LISTING_DELIST_STEPS[0],
      recipientCount: 1,
      signerAddress: null,
      nonce: null,
      rawTx: null,
      txHash: null,
      status: OperationStatus.PENDING,
      submittedAt: null,
      confirmedAt: null,
      finalizedAt: null,
      mintCount: 1,
    });

    await manager.insert(OutboxEntity, {
      id: input.outboxId,
      operationId: input.operationId,
      topic: OutboxTopic.LISTING_DELETE_V1,
      payload,
      sentAt: null,
    });
  }
}
