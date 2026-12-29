import { HttpException, Injectable } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { DataSource, EntityManager, QueryFailedError } from 'typeorm';
import { z } from 'zod';
import {
  IdempotencyOperation,
  idempotencyScope,
} from '../idempotency/idempotency-scope';
import { VerifiedToken } from '../auth/application/ports/token-verifier.port';
import {
  AcceptedPointType,
  acceptedPointTypeSchema,
  CreatePointType,
} from './point-type.dto';

const operationKind = 'POINT_TYPE_CREATE';
const merchantStatusSchema = z.object({ status: z.string() });
const savedRequestSchema = z.object({
  fingerprint: z.string(),
  response_status: z.number().nullable(),
  response_body: z.unknown(),
});
const databaseErrorSchema = z.object({
  code: z.string(),
  constraint: z.string().optional(),
});

function requestError(status: number, code: string, message: string) {
  return new HttpException({ code, message }, status);
}

function inactiveMerchant() {
  return requestError(
    403,
    'MERCHANT_NOT_ACTIVE',
    'The merchant must be active.',
  );
}

function forbidden() {
  return requestError(
    403,
    'FORBIDDEN',
    'An active merchant administrator session is required.',
  );
}

function mapAdmissionError(error: unknown): unknown {
  if (!(error instanceof QueryFailedError)) return error;
  const parsed = databaseErrorSchema.safeParse(error.driverError);
  if (!parsed.success) return error;

  const { code, constraint } = parsed.data;
  if (code === '23505' && constraint === 'uq_point_name') {
    return requestError(
      409,
      'NAME_TAKEN',
      'This merchant already uses this name.',
    );
  }
  if (code === '23505' && constraint === 'uq_point_symbol') {
    return requestError(
      409,
      'SYMBOL_TAKEN',
      'This merchant already uses this symbol.',
    );
  }
  if (code === '23514' && constraint === 'trg_point_type_merchant_active') {
    return inactiveMerchant();
  }
  return error;
}

@Injectable()
export class PointTypeService {
  constructor(private readonly database: DataSource) {}

  async create(
    { subject, sessionId }: VerifiedToken,
    key: string,
    draft: CreatePointType,
  ): Promise<AcceptedPointType> {
    if (subject.kind !== 'MERCHANT_ADMIN') {
      throw forbidden();
    }
    if (!subject.merchantId) {
      throw requestError(
        403,
        'MERCHANT_REQUIRED',
        'Merchant onboarding is required before creating point types.',
      );
    }

    const merchantId = subject.merchantId;
    const scope = idempotencyScope({
      actor: subject,
      operation: IdempotencyOperation.CREATE_POINT_TYPE,
    });
    const fingerprint = `0x${createHash('sha256')
      .update(JSON.stringify({ merchantId, ...draft }))
      .digest('hex')}`;

    try {
      return await this.database.transaction('READ COMMITTED', async (db) => {
        const merchant = await this.authorize(db, {
          merchantId,
          adminId: subject.id,
          sessionId,
        });
        const reservation = await db.query<unknown[]>(
          `INSERT INTO idempotency_key (id, scope, key, fingerprint, expires_at)
           VALUES ($1, $2, $3, $4, now() + interval '72 hours')
           ON CONFLICT (scope, key) DO NOTHING
           RETURNING id`,
          [`ik_${randomUUID()}`, scope, key, fingerprint],
        );
        if (reservation.length === 0) {
          return this.replay(db, { scope, key, fingerprint });
        }

        if (merchant.status !== 'ACTIVE') throw inactiveMerchant();
        await this.requireWallet(db, merchantId);

        if (!draft.business) {
          throw requestError(
            400,
            'VALIDATION_FAILED',
            'A business configuration is required.',
          );
        }
        if (
          draft.business.model === 1 &&
          Date.parse(draft.business.programExpireAt) <= Date.now()
        ) {
          throw requestError(
            400,
            'VALIDATION_FAILED',
            'Program expiry must be in the future.',
          );
        }
        const body = {
          ...draft,
          business: draft.business,
          pointTypeId: `pt_${randomUUID()}`,
          operationId: `op_${randomUUID()}`,
          status: 'REQUESTED',
        } satisfies AcceptedPointType;
        await this.enqueue(db, merchantId, body);
        await db.query(
          `UPDATE idempotency_key
              SET operation_id = $1, response_status = 202, response_body = $2
            WHERE scope = $3 AND key = $4`,
          [body.operationId, JSON.stringify(body), scope, key],
        );
        return body;
      });
    } catch (error) {
      throw mapAdmissionError(error);
    }
  }

  private async authorize(
    db: EntityManager,
    identity: { merchantId: string; adminId: string; sessionId: string },
  ) {
    const rows = await db.query<unknown[]>(
      `SELECT m.status
         FROM merchant m
         JOIN merchant_admin a ON a.merchant_id = m.id
         JOIN auth_session s ON s.merchant_admin_id = a.id
        WHERE m.id = $1 AND a.id = $2 AND s.id = $3 AND a.disabled_at IS NULL
          AND s.subject_kind = 'MERCHANT_ADMIN'
          AND s.revoked_at IS NULL AND s.expires_at > clock_timestamp()
        FOR SHARE OF m, a, s`,
      [identity.merchantId, identity.adminId, identity.sessionId],
    );
    if (rows.length === 0) throw forbidden();
    return merchantStatusSchema.parse(rows[0]);
  }

  private async requireWallet(db: EntityManager, merchantId: string) {
    const wallets = await db.query<unknown[]>(
      `SELECT id FROM wallet
        WHERE owner_kind = 'MERCHANT' AND owner_id = $1 AND status = 'LIVE'
          AND address ~ '^0x[0-9a-f]{40}$' AND address <> $2
        FOR SHARE`,
      [merchantId, '0x' + '0'.repeat(40)],
    );
    if (wallets.length === 0) {
      throw requestError(
        422,
        'MERCHANT_WALLET_NOT_READY',
        'The merchant must have a live wallet.',
      );
    }
  }

  private async replay(
    db: EntityManager,
    request: { scope: string; key: string; fingerprint: string },
  ) {
    const rows = await db.query<unknown[]>(
      `SELECT fingerprint, response_status, response_body
         FROM idempotency_key WHERE scope = $1 AND key = $2`,
      [request.scope, request.key],
    );
    const saved = savedRequestSchema.parse(rows[0]);
    if (saved.fingerprint !== request.fingerprint) {
      throw requestError(
        409,
        'IDEMPOTENCY_KEY_REUSED',
        'This Idempotency-Key was used with a different request.',
      );
    }
    if (saved.response_status !== 202) {
      throw requestError(
        409,
        'IDEMPOTENCY_KEY_IN_PROGRESS',
        'This request is still in progress.',
      );
    }
    return acceptedPointTypeSchema.parse(saved.response_body);
  }

  private async enqueue(
    db: EntityManager,
    merchantId: string,
    {
      pointTypeId,
      operationId,
      name,
      symbol,
      decimals,
      business,
    }: AcceptedPointType & { business: CreatePointType['business'] },
  ) {
    await db.query(
      `INSERT INTO point_type (id, merchant_id, name, name_normalized, symbol, decimals,
         business_model, program_start_at, program_expire_at, lot_policy)
       VALUES ($1, $2, $3, lower(trim($3)), $4, $5, $6, $7, $8, $9)`,
      [
        pointTypeId,
        merchantId,
        name,
        symbol,
        decimals,
        business.model,
        business.model === 1 ? business.programStartAt : null,
        business.model === 1 ? business.programExpireAt : null,
        business.model !== 1 ? business.lotPolicy : null,
      ],
    );
    const payload = JSON.stringify({
      pointTypeId,
      merchantId,
      name,
      symbol,
      business,
    });
    await db.query(
      "SELECT set_config('app.operation_actor', 'MERCHANT_ADMIN', true)",
    );
    await db.query(
      `INSERT INTO operation (id, actor_scope, kind, subject_id, payload)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        operationId,
        `merchant:${merchantId}`,
        operationKind,
        pointTypeId,
        payload,
      ],
    );
    await db.query(
      `INSERT INTO operation_step (id, operation_id, step_index, name)
       VALUES ($1, $2, 1, 'deployPointToken'), ($3, $2, 2, 'configureBusiness')`,
      [`st_${randomUUID()}`, operationId, `st_${randomUUID()}`],
    );
    await db.query(
      `INSERT INTO outbox (id, operation_id, topic, payload)
       VALUES ($1, $2, 'point-type.create.v1', $3)`,
      [`obx_${randomUUID()}`, operationId, payload],
    );
  }
}
