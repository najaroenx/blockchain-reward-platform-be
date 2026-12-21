import { Injectable } from '@nestjs/common';
import {
  ListingEntity,
  ListingItemEntity,
  OperationEntity,
  OperationStepEntity,
  OutboxEntity,
  ReservationEntity,
} from '@app/database';
import { EntityManager, QueryFailedError } from 'typeorm';
import {
  AccountStatus,
  ActorKind,
  CouponCodeState,
  OperationKind,
  OperationStatus,
  OutboxTopic,
  ReservationSubjectType,
  TokenTypeStatus,
  WalletStatus,
} from '../../common/domain/enums';
import { IdempotencyService } from '../../idempotency/idempotency.service';
import {
  CouponTypeNotFoundException,
  CouponTypeNotListableException,
  ForbiddenSellerException,
  InsufficientCouponBalanceException,
  InvalidListingPriceException,
  PointTypeNotFoundException,
  PointTypeNotReadyException,
  SellerNotActiveException,
  SellerWalletNotReadyException,
} from '../application/exceptions/create-listing.exceptions';
import {
  CreateListingResult,
  CreateListingWrite,
  ListingCreatePort,
  ListingSellerAuth,
} from '../application/ports/listing-create.port';
import {
  LISTING_CREATE_STEPS,
  ListingPaymentKind,
  ListingStatus,
} from '../domain/listing.vo';

const ZERO_ADDRESS = '0x' + '0'.repeat(40);

interface DriverErrorShape {
  code?: string;
  constraint?: string;
  message?: string;
}

interface CouponTypeRow {
  status: string;
  not_expired: boolean;
  contract_address: string | null;
  chain_type_id: string | null;
}

interface PointTypeRow {
  status: string;
  contract_address: string | null;
}

function mapDatabaseError(error: unknown): unknown {
  if (!(error instanceof QueryFailedError)) {
    return error;
  }
  const driver = (error.driverError ?? {}) as DriverErrorShape;
  if (
    (driver.code === '23505' &&
      driver.constraint === 'uq_reservation_exclusive') ||
    (driver.code === '23514' &&
      (driver.constraint === 'trg_listing_item_valid' ||
        driver.constraint === 'trg_listing_item_count'))
  ) {
    return new InsufficientCouponBalanceException();
  }
  if (
    driver.code === '23514' &&
    driver.constraint === 'ck_listing_unit_price_uint256'
  ) {
    return new InvalidListingPriceException();
  }
  return error;
}

@Injectable()
export class SqlListingCreate implements ListingCreatePort {
  constructor(private readonly idempotency: IdempotencyService) {}

  async create(input: CreateListingWrite): Promise<CreateListingResult> {
    try {
      return await this.idempotency.execute(
        {
          scope: input.scope,
          key: input.idempotencyKey,
          fingerprint: input.fingerprint,
          expiresAt: input.idempotencyExpiresAt,
          authorize: (manager) => this.authorizeSeller(manager, input.auth),
        },
        async (manager) => {
          await this.insertListingGraph(manager, input);
          return {
            operationId: input.operationId,
            responseStatus: input.responseStatus,
            responseBody: input.responseBody,
          };
        },
      );
    } catch (error) {
      throw mapDatabaseError(error);
    }
  }

  private async authorizeSeller(
    manager: EntityManager,
    auth: ListingSellerAuth,
  ): Promise<void> {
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
        [auth.sellerId, auth.adminId, auth.sessionId, ActorKind.MERCHANT_ADMIN],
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
      [auth.sellerId, auth.sessionId, ActorKind.CUSTOMER],
    );
    if (rows.length === 0) {
      throw new ForbiddenSellerException();
    }
    if (rows[0].status !== AccountStatus.ACTIVE) {
      throw new SellerNotActiveException();
    }
  }

  private async requireSellerWallet(
    manager: EntityManager,
    sellerKind: string,
    sellerId: string,
  ): Promise<string> {
    const rows = await manager.query<Array<{ address: string }>>(
      `SELECT address
         FROM wallet
        WHERE owner_kind = $1 AND owner_id = $2 AND status = $3
          AND address ~ '^0x[0-9a-fA-F]{40}$' AND lower(address) <> $4
        FOR SHARE`,
      [sellerKind, sellerId, WalletStatus.LIVE, ZERO_ADDRESS],
    );
    if (rows.length === 0) {
      throw new SellerWalletNotReadyException();
    }
    return rows[0].address;
  }

  private async requireListableCouponType(
    manager: EntityManager,
    couponTypeId: string,
  ): Promise<{ contractAddress: string; chainTypeId: string }> {
    const rows = await manager.query<CouponTypeRow[]>(
      `SELECT t.status,
              (t.expires_at > transaction_timestamp()) AS not_expired,
              c.contract_address,
              c.chain_type_id
         FROM coupon_type t
         LEFT JOIN coupon_type_chain c ON c.coupon_type_id = t.id
        WHERE t.id = $1
        FOR SHARE OF t`,
      [couponTypeId],
    );
    if (rows.length === 0) {
      throw new CouponTypeNotFoundException(couponTypeId);
    }
    const row = rows[0];
    if (
      row.status !== TokenTypeStatus.LIVE ||
      !row.not_expired ||
      !row.contract_address ||
      !row.chain_type_id
    ) {
      throw new CouponTypeNotListableException();
    }
    return {
      contractAddress: row.contract_address,
      chainTypeId: row.chain_type_id,
    };
  }

  private async requirePaymentPointToken(
    manager: EntityManager,
    pointTypeId: string,
  ): Promise<string> {
    const rows = await manager.query<PointTypeRow[]>(
      `SELECT p.status, c.contract_address
         FROM point_type p
         LEFT JOIN point_type_chain c ON c.point_type_id = p.id
        WHERE p.id = $1
        FOR SHARE OF p`,
      [pointTypeId],
    );
    if (rows.length === 0) {
      throw new PointTypeNotFoundException(pointTypeId);
    }
    const row = rows[0];
    if (row.status !== TokenTypeStatus.LIVE || !row.contract_address) {
      throw new PointTypeNotReadyException();
    }
    return row.contract_address;
  }

  private async allocateAvailableCouponCodes(
    manager: EntityManager,
    couponTypeId: string,
    sellerKind: string,
    sellerId: string,
    quantity: number,
  ): Promise<string[]> {
    const rows = await manager.query<Array<{ id: string }>>(
      `SELECT cc.id
         FROM coupon_code cc
        WHERE cc.coupon_type_id = $1
          AND cc.state = $2
          AND cc.holder_kind = $3
          AND cc.holder_id = $4
          AND NOT EXISTS (
            SELECT 1
              FROM listing_item li
              JOIN listing l ON l.id = li.listing_id
             WHERE li.coupon_code_id = cc.id
               AND l.status = ANY($5)
          )
          AND NOT EXISTS (
            SELECT 1
              FROM reservation r
             WHERE r.subject_type = $6
               AND r.subject_id = cc.id
               AND r.released_at IS NULL
          )
        ORDER BY cc.id ASC
        LIMIT $7
        FOR NO KEY UPDATE OF cc SKIP LOCKED`,
      [
        couponTypeId,
        CouponCodeState.HELD,
        sellerKind,
        sellerId,
        [ListingStatus.PENDING, ListingStatus.ACTIVE],
        ReservationSubjectType.COUPON_UNIT,
        quantity,
      ],
    );
    if (rows.length < quantity) {
      throw new InsufficientCouponBalanceException();
    }
    return rows.map((row) => row.id);
  }

  private async insertListingGraph(
    manager: EntityManager,
    input: CreateListingWrite,
  ): Promise<void> {
    const { listing } = input;
    const sellerWalletAddress = await this.requireSellerWallet(
      manager,
      listing.sellerKind,
      listing.sellerId,
    );
    const couponChain = await this.requireListableCouponType(
      manager,
      listing.couponTypeId,
    );
    const paymentTokenAddress =
      listing.paymentKind === ListingPaymentKind.POINT && listing.pointTypeId
        ? await this.requirePaymentPointToken(manager, listing.pointTypeId)
        : null;

    const allocatedCodeIds = await this.allocateAvailableCouponCodes(
      manager,
      listing.couponTypeId,
      listing.sellerKind,
      listing.sellerId,
      listing.quantity,
    );

    await manager.insert(ListingEntity, {
      id: listing.listingId,
      sellerKind: listing.sellerKind,
      sellerId: listing.sellerId,
      couponTypeId: listing.couponTypeId,
      unitPrice: listing.unitPrice,
      quantity: listing.quantity,
      status: ListingStatus.PENDING,
      createdAt: listing.createdAt,
      activeAt: null,
      closedAt: null,
    });

    await manager.insert(
      ListingItemEntity,
      allocatedCodeIds.map((codeId, index) => ({
        id: `${listing.listingId}_i${index + 1}`,
        listingId: listing.listingId,
        couponCodeId: codeId,
      })),
    );

    const payload: Record<string, unknown> = {
      listingId: listing.listingId,
      sellerKind: listing.sellerKind,
      sellerId: listing.sellerId,
      sellerWalletAddress,
      couponTypeId: listing.couponTypeId,
      couponContractAddress: couponChain.contractAddress,
      chainTypeId: couponChain.chainTypeId,
      unitPrice: listing.unitPrice,
      quantity: listing.quantity,
      paymentKind: listing.paymentKind,
      pointTypeId: listing.pointTypeId,
      paymentTokenAddress,
    };

    await manager.query("SELECT set_config('app.operation_actor', $1, true)", [
      input.auth.actor,
    ]);

    await manager.insert(OperationEntity, {
      id: input.operationId,
      actorScope: input.scope,
      kind: OperationKind.LISTING_CREATE,
      status: OperationStatus.PENDING,
      subjectId: listing.listingId,
      payload,
      errorNote: null,
      createdAt: listing.createdAt,
      finalizedAt: null,
    });

    await manager.insert(ReservationEntity, [
      ...allocatedCodeIds.map((codeId, index) => ({
        id: `${input.operationId}_rc${index + 1}`,
        operationId: input.operationId,
        subjectType: ReservationSubjectType.COUPON_UNIT,
        subjectId: codeId,
        amount: '1',
        createdAt: listing.createdAt,
        releasedAt: null,
      })),
      {
        id: `${input.operationId}_rl`,
        operationId: input.operationId,
        subjectType: ReservationSubjectType.LISTING,
        subjectId: listing.listingId,
        amount: '1',
        createdAt: listing.createdAt,
        releasedAt: null,
      },
    ]);

    await manager.insert(OperationStepEntity, [
      {
        id: `${input.operationId}_s1`,
        operationId: input.operationId,
        stepIndex: 1,
        name: LISTING_CREATE_STEPS[0],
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
      },
      {
        id: `${input.operationId}_s2`,
        operationId: input.operationId,
        stepIndex: 2,
        name: LISTING_CREATE_STEPS[1],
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
      },
    ]);

    await manager.insert(OutboxEntity, {
      id: input.outboxId,
      operationId: input.operationId,
      topic: OutboxTopic.LISTING_CREATE_V1,
      payload,
      createdAt: listing.createdAt,
      sentAt: null,
    });
  }
}
