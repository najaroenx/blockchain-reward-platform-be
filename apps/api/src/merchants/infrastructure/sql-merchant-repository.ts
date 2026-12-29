import { Injectable } from '@nestjs/common';
import { IdempotencyKeyEntity, MerchantAdminEntity } from '@app/database';
import { DataSource, EntityManager, QueryFailedError } from 'typeorm';
import {
  InvalidAdminSessionException,
  RoleForbiddenException,
} from '../../auth/application/exceptions/auth.exceptions';
import { VerifiedToken } from '../../auth/application/ports/token-verifier.port';
import { AdminSessionAuthorizer } from '../../auth/infrastructure/admin-session-authorizer';
import { ActorKind } from '../../common/domain/enums';
import {
  IdempotencyInProgressException,
  IdempotencyKeyConflictException,
} from '../../idempotency/idempotency.exceptions';
import { IdempotencyService } from '../../idempotency/idempotency.service';
import {
  AccountDisabledException,
  MerchantAlreadyBoundException,
  MerchantSignupUnavailableException,
} from '../application/exceptions/merchant.exceptions';
import {
  AdminSessionLookup,
  AdmitMerchantWrite,
  AuthorizedMerchantViewer,
  MerchantRepositoryPort,
  MerchantSignupStore,
  MerchantView,
  SavedMerchantSignup,
} from '../application/ports/merchant-repository.port';

@Injectable()
export class SqlMerchantRepository implements MerchantRepositoryPort {
  constructor(
    private readonly dataSource: DataSource,
    private readonly idempotency: IdempotencyService,
    private readonly sessionAuthorizer: AdminSessionAuthorizer,
  ) {}

  async withSignupLock<T>(
    scope: string,
    work: (store: MerchantSignupStore) => Promise<T>,
  ): Promise<T> {
    const runner = this.dataSource.createQueryRunner();
    const lockName = `merchant-signup:${scope}`;
    let acquired = false;
    try {
      const [lock] = (await runner.query(
        'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired',
        [lockName],
      )) as { acquired: boolean }[];
      acquired = lock.acquired;
      if (!acquired) {
        throw new IdempotencyInProgressException(
          'This request is still in progress.',
        );
      }
      return await work({
        inspectAdminSession: (adminId, sessionId) =>
          this.inspectAdminSession(adminId, sessionId, runner.manager),
        findSignup: (key) => this.findSignup(scope, key, runner.manager),
        admitMerchant: (input) => this.admitMerchant(input, runner.manager),
      });
    } catch (error) {
      if (!(error instanceof QueryFailedError)) throw error;
      throw new MerchantSignupUnavailableException(error);
    } finally {
      try {
        if (acquired) {
          await runner.query(
            'SELECT pg_advisory_unlock(hashtextextended($1, 0))',
            [lockName],
          );
        }
      } finally {
        await runner.release();
      }
    }
  }

  private async inspectAdminSession(
    adminId: string,
    sessionId: string,
    manager: EntityManager,
  ): Promise<AdminSessionLookup> {
    const [row] = await manager.query<
      Array<{
        admin_id: string;
        merchant_id: string | null;
        disabled_at: Date | null;
        session_live: boolean;
      }>
    >(
      `SELECT a.id AS admin_id,
              a.merchant_id,
              a.disabled_at,
              (
                s.id IS NOT NULL
                AND s.revoked_at IS NULL
                AND s.expires_at > clock_timestamp()
              ) AS session_live
         FROM merchant_admin a
         LEFT JOIN auth_session s
           ON s.id = $2
          AND s.merchant_admin_id = a.id
          AND s.subject_kind = 'MERCHANT_ADMIN'
        WHERE a.id = $1`,
      [adminId, sessionId],
    );
    if (!row) {
      return { status: 'MISSING_OR_INVALID_SESSION' };
    }
    if (row.disabled_at !== null) {
      return { status: 'DISABLED' };
    }
    if (!row.session_live) {
      return { status: 'MISSING_OR_INVALID_SESSION' };
    }
    return {
      status: 'LIVE',
      adminId: row.admin_id,
      merchantId: row.merchant_id ?? null,
    };
  }

  private async findSignup(
    scope: string,
    key: string,
    manager: EntityManager,
  ): Promise<SavedMerchantSignup | null> {
    const saved = await manager
      .getRepository(IdempotencyKeyEntity)
      .findOneBy({ scope, key });
    if (!saved) return null;
    return {
      fingerprint: saved.fingerprint,
      responseStatus: saved.responseStatus,
      responseBody: saved.responseBody,
    };
  }

  private async admitMerchant(
    input: AdmitMerchantWrite,
    connection: EntityManager,
  ): Promise<{ httpStatus: number; body: Record<string, unknown> }> {
    return connection
      .transaction(async (manager) => {
        const existing = await this.idempotency.reserve(
          input.scope,
          input.idempotencyKey,
          input.fingerprint,
          input.idempotencyExpiresAt,
          manager,
        );
        if (existing) {
          if (existing.responseBody === null) {
            throw new IdempotencyInProgressException(
              'This request is still in progress.',
            );
          }
          if (existing.responseStatus !== 201) {
            throw new MerchantSignupUnavailableException();
          }
          return {
            httpStatus: existing.responseStatus,
            body: existing.responseBody,
          };
        }

        if (input.wallet !== null && input.responseBody !== null) {
          const wallet = input.wallet;
          const kmsKeyRef = wallet.keyRef.startsWith('kms://')
            ? wallet.keyRef
            : null;
          const payloadJson = JSON.stringify({
            merchantId: input.merchantId,
            walletAddress: wallet.address,
          });
          const bound = await manager.query<Array<{ id: string }>>(
            `WITH actor AS (
               SELECT set_config('app.operation_actor', 'MERCHANT_ADMIN', true)
             ),
             locked_adm AS (
               SELECT id
                 FROM merchant_admin
                WHERE id = $4
                  AND merchant_id IS NULL
                  AND disabled_at IS NULL
                  FOR UPDATE
             ),
             ins_mch AS (
               INSERT INTO merchant (id, name, status, created_at, activated_at)
               SELECT $1, $2, 'PENDING', $3, NULL
                 FROM locked_adm
            RETURNING id
             ),
             upd_adm AS (
               UPDATE merchant_admin a
                  SET merchant_id = m.id
                 FROM ins_mch m
                WHERE a.id = $4
            RETURNING a.id
             ),
             ins_wallet AS (
               INSERT INTO wallet
                 (id, address, key_ref, owner_kind, owner_id, created_at, kms_key_ref, status, live_at)
               SELECT $5, $6, $7, 'MERCHANT', $1, $3, $8, 'REQUESTED', NULL
                 FROM actor, upd_adm
             ),
             ins_op AS (
               INSERT INTO operation
                 (id, actor_scope, kind, status, subject_id, payload, error_note, created_at, finalized_at)
               SELECT $9, $10, 'MERCHANT_PROVISION', 'PENDING', $1, $11::json, NULL, $3, NULL
                 FROM actor, upd_adm
             ),
             ins_steps AS (
               INSERT INTO operation_step
                 (id, operation_id, step_index, name, recipient_count, status, mint_count)
               SELECT v.step_id, $9, v.step_index, v.step_name, 1, 'PENDING', 1
                 FROM upd_adm
                 CROSS JOIN (
                   VALUES
                     ($12::text, 1, 'whitelistMerchant'::text),
                     ($13::text, 2, 'setApprovalForAll'::text)
                 ) AS v(step_id, step_index, step_name)
             ),
             ins_outbox AS (
               INSERT INTO outbox (id, operation_id, topic, payload, created_at, sent_at)
               SELECT $14, $9, 'merchant.provision.v1', $11::json, $3, NULL
                 FROM upd_adm
             ),
             upd_idem AS (
               UPDATE idempotency_key
                  SET response_status = $15,
                      response_body = $16::json,
                      operation_id = $9
                 FROM upd_adm
                WHERE scope = $17 AND key = $18
             )
             SELECT id FROM upd_adm`,
            [
              input.merchantId,
              input.merchantName,
              input.createdAt,
              input.adminId,
              wallet.id,
              wallet.address,
              wallet.keyRef,
              kmsKeyRef,
              input.operationId,
              `merchant:${input.merchantId}`,
              payloadJson,
              `${input.operationId}_s1`,
              `${input.operationId}_s2`,
              input.outboxId,
              input.responseStatus,
              JSON.stringify(input.responseBody),
              input.scope,
              input.idempotencyKey,
            ],
          );
          if (bound.length === 1) {
            return {
              httpStatus: input.responseStatus,
              body: input.responseBody,
            };
          }
        }

        const current = await manager
          .getRepository(MerchantAdminEntity)
          .findOne({
            select: { merchantId: true, disabledAt: true },
            where: { id: input.adminId },
          });
        if (!current) {
          throw new InvalidAdminSessionException();
        }
        if (current.disabledAt !== null) {
          throw new AccountDisabledException();
        }
        if (current.merchantId !== null) {
          throw new MerchantAlreadyBoundException();
        }
        throw new MerchantSignupUnavailableException();
      })
      .catch((error: unknown) => {
        if (
          error instanceof IdempotencyInProgressException ||
          error instanceof IdempotencyKeyConflictException ||
          error instanceof InvalidAdminSessionException ||
          error instanceof AccountDisabledException ||
          error instanceof MerchantAlreadyBoundException ||
          error instanceof MerchantSignupUnavailableException
        ) {
          throw error;
        }
        throw new MerchantSignupUnavailableException(error);
      });
  }

  async authorizeViewer(
    identity: VerifiedToken,
  ): Promise<AuthorizedMerchantViewer> {
    if (identity.subject.kind === ActorKind.CUSTOMER) {
      throw new RoleForbiddenException();
    }
    if (identity.subject.kind === ActorKind.PLATFORM_ADMIN) {
      await this.sessionAuthorizer.requireLiveSession(
        this.dataSource.manager,
        identity,
      );
      return { kind: 'PLATFORM_ADMIN' };
    }
    if (identity.subject.kind !== ActorKind.MERCHANT_ADMIN) {
      throw new InvalidAdminSessionException();
    }
    const lookup = await this.inspectAdminSession(
      identity.subject.id,
      identity.sessionId,
      this.dataSource.manager,
    );
    if (lookup.status !== 'LIVE') {
      throw new InvalidAdminSessionException();
    }
    if (
      identity.subject.merchantId !== undefined &&
      identity.subject.merchantId !== null &&
      lookup.merchantId !== identity.subject.merchantId
    ) {
      throw new InvalidAdminSessionException();
    }
    return {
      kind: 'MERCHANT_ADMIN',
      merchantId: lookup.merchantId,
    };
  }

  async findById(merchantId: string): Promise<MerchantView | null> {
    const [row] = await this.dataSource.query<
      Array<{
        merchantId: string;
        name: string;
        status: string;
        createdAt: Date;
        activatedAt: Date | null;
        walletAddress: string | null;
        walletReady: boolean | null;
      }>
    >(
      `SELECT m.id AS "merchantId",
              m.name,
              m.status,
              m.created_at AS "createdAt",
              m.activated_at AS "activatedAt",
              w.address AS "walletAddress",
              (w.status = 'LIVE') AS "walletReady"
         FROM merchant m
         LEFT JOIN wallet w
           ON w.owner_kind = 'MERCHANT'
          AND w.owner_id = m.id
        WHERE m.id = $1`,
      [merchantId],
    );
    if (!row) return null;

    return {
      merchantId: row.merchantId,
      name: row.name,
      status: row.status,
      createdAt:
        row.createdAt instanceof Date ? row.createdAt : new Date(row.createdAt),
      activatedAt:
        row.activatedAt === null
          ? null
          : row.activatedAt instanceof Date
          ? row.activatedAt
          : new Date(row.activatedAt),
      walletAddress: row.walletAddress ?? null,
      walletReady: Boolean(row.walletReady),
    };
  }
}
