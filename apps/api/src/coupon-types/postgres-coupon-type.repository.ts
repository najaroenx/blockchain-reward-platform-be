import { Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import {
  IdempotencyOperation,
  idempotencyScope,
} from '../idempotency/idempotency-scope';
import { MerchantIdentity } from './coupon-type.auth';
import {
  AcceptedCouponType,
  acceptedCouponTypeSchema,
  CouponStatus,
  couponStatusSchema,
  CouponTypeView,
  CreateCouponType,
  formatThaiDate,
} from './coupon-type.dto';
import {
  CouponTypeError,
  merchantNotReady,
  unauthorized,
  validationError,
} from './coupon-type.error';
import { CouponTypeRepository } from './coupon-type.service';

const savedResponseSchema = z.object({
  id: z.string(),
  operation_id: z.string().nullable(),
  fingerprint: z.string(),
  response_status: z.number().nullable(),
  response_body: z.unknown(),
});
const databaseErrorSchema = z.object({
  code: z.string(),
  constraint: z.string().optional(),
});
const couponRowSchema = z.object({
  id: z.string(),
  name: z.string(),
  face_value: z.string(),
  total_supply: z.number().int(),
  status: couponStatusSchema,
  issued_count: z.number().int(),
  starts_at: z.date(),
  expires_at: z.date(),
  contract_address: z.string().nullable(),
  chain_type_id: z.string().nullable(),
});

@Injectable()
export class PostgresCouponTypeRepository
  extends CouponTypeRepository
  implements OnApplicationShutdown
{
  private readonly logger = new Logger(PostgresCouponTypeRepository.name);
  private readonly pool?: Pool;

  constructor() {
    super();
    if (process.env.DATABASE_URL) {
      this.pool = new Pool({
        connectionString: process.env.DATABASE_URL,
        connectionTimeoutMillis: 3000,
      });
      this.pool.on('error', () =>
        this.logger.warn({ event: 'coupon_database_connection_lost' }),
      );
    }
  }

  async onApplicationShutdown(): Promise<void> {
    await this.pool?.end();
  }

  async admit(
    identity: MerchantIdentity,
    key: string,
    draft: CreateCouponType,
  ) {
    const scope = idempotencyScope({
      actor: identity,
      operation: IdempotencyOperation.CREATE_COUPON_TYPE,
    });
    const idempotencyKeyId = `ik_${randomUUID()}`;
    const fingerprint =
      '0x' +
      createHash('sha256')
        .update(JSON.stringify({ operation: 'COUPON_TYPE_CREATE', ...draft }))
        .digest('hex');

    const admission = await this.transaction(async (client) => {
      const status = await this.authorize(client, identity);
      // The unique key serializes concurrent admissions and keeps the response with the write.
      const reserved = await client.query(
        `INSERT INTO idempotency_key (id, scope, key, fingerprint, expires_at)
         VALUES ($1, $2, $3, $4, now() + interval '72 hours')
         ON CONFLICT (scope, key) DO NOTHING`,
        [idempotencyKeyId, scope, key, fingerprint],
      );
      if (reserved.rowCount === 0) {
        return {
          ...(await this.replay(client, scope, key, fingerprint)),
          replayed: true,
        };
      }
      if (status !== 'ACTIVE') throw merchantNotReady();
      const expiry = await client.query<{ valid: boolean }>(
        'SELECT $1::timestamptz > transaction_timestamp() AS valid',
        [draft.expiresAt],
      );
      if (expiry.rows[0]?.valid !== true) {
        throw validationError('expiresAt', 'expiresAt ต้องอยู่ในอนาคต');
      }

      const couponTypeId = `ct_${randomUUID()}`;
      const operationId = `op_${randomUUID()}`;
      await client.query(
        `INSERT INTO coupon_type
           (id, merchant_id, name, name_normalized, face_value, total_supply, starts_at, expires_at)
         VALUES ($1, $2, $3, lower(trim($3)), $4, $5, $6, $7)`,
        [
          couponTypeId,
          identity.merchantId,
          draft.name,
          draft.faceValue,
          draft.totalSupply,
          draft.startsAt,
          draft.expiresAt,
        ],
      );
      const payload = JSON.stringify({
        couponTypeId,
        merchantId: identity.merchantId,
        ...draft,
        startDate: String(Date.parse(draft.startsAt) / 1000),
        expireDate: String(Date.parse(draft.expiresAt) / 1000),
      });
      // The operation trigger writes the initial PENDING event under this actor.
      await client.query(
        "SELECT set_config('app.operation_actor', 'MERCHANT_ADMIN', true)",
      );
      await client.query(
        `INSERT INTO operation (id, actor_scope, kind, subject_id, payload)
         VALUES ($1, $2, 'COUPON_TYPE_CREATE', $3, $4)`,
        [operationId, scope, couponTypeId, payload],
      );
      await client.query(
        `INSERT INTO operation_step (id, operation_id, step_index, name)
         VALUES ($1, $2, 1, 'createCouponType')`,
        [`st_${randomUUID()}`, operationId],
      );
      await client.query(
        `INSERT INTO outbox (id, operation_id, topic, payload)
         VALUES ($1, $2, 'coupon.type.create.v1', $3)`,
        [`obx_${randomUUID()}`, operationId, payload],
      );
      const body: AcceptedCouponType = {
        ...draft,
        couponTypeId,
        operationId,
        status: 'REQUESTED',
      };
      await client.query(
        `UPDATE idempotency_key SET operation_id = $1, response_status = 202, response_body = $2
          WHERE scope = $3 AND key = $4`,
        [operationId, JSON.stringify(body), scope, key],
      );
      return { body, replayed: false, idempotencyKeyId };
    });
    const { body, replayed } = admission;
    this.logger.log({
      event: replayed
        ? 'coupon_idempotency_replayed'
        : 'coupon_idempotency_recorded',
      scope,
      idempotencyKeyId: admission.idempotencyKeyId,
      operationId: body.operationId,
    });
    return { body, replayed };
  }

  async list(
    identity: MerchantIdentity,
    status?: CouponStatus,
  ): Promise<CouponTypeView[]> {
    return this.transaction(async (client) => {
      await this.authorize(client, identity);
      const result = await client.query(
        `SELECT t.id, t.name, t.face_value, t.total_supply, t.status, t.issued_count,
                t.starts_at, t.expires_at, c.contract_address, c.chain_type_id
           FROM coupon_type t LEFT JOIN coupon_type_chain c ON c.coupon_type_id = t.id
          WHERE t.merchant_id = $1 AND ($2::text IS NULL OR t.status = $2)
          ORDER BY t.created_at, t.id`,
        [identity.merchantId, status ?? null],
      );
      return z
        .array(couponRowSchema)
        .parse(result.rows)
        .map((row) => ({
          couponTypeId: row.id,
          name: row.name,
          faceValue: row.face_value,
          totalSupply: row.total_supply,
          status: row.status,
          startsAt: formatThaiDate(row.starts_at),
          expiresAt: formatThaiDate(row.expires_at),
          issuedCount: row.issued_count,
          remainingSupply: row.total_supply - row.issued_count,
          chain:
            row.contract_address !== null && row.chain_type_id !== null
              ? {
                  contractAddress: row.contract_address,
                  chainTypeId: row.chain_type_id,
                }
              : null,
        }));
    });
  }

  private async authorize(
    client: PoolClient,
    identity: MerchantIdentity,
  ): Promise<string> {
    const result = await client.query<{ status: string }>(
      `SELECT m.status FROM merchant m
       JOIN merchant_admin a ON a.merchant_id = m.id
       JOIN auth_session s ON s.merchant_admin_id = a.id
       WHERE m.id = $1 AND a.id = $2 AND s.id = $3
         AND a.disabled_at IS NULL AND s.subject_kind = 'MERCHANT_ADMIN'
         AND s.revoked_at IS NULL AND s.expires_at > clock_timestamp()
       FOR SHARE OF m, a, s`,
      [identity.merchantId, identity.adminId, identity.sessionId],
    );
    if (!result.rows[0]) throw unauthorized();
    return result.rows[0].status;
  }

  private async replay(
    client: PoolClient,
    scope: string,
    key: string,
    fingerprint: string,
  ) {
    const result = await client.query(
      `SELECT id, operation_id, fingerprint, response_status, response_body
       FROM idempotency_key WHERE scope = $1 AND key = $2`,
      [scope, key],
    );
    const prior = savedResponseSchema.parse(result.rows[0]);
    const logContext = {
      scope,
      idempotencyKeyId: prior.id,
      operationId: prior.operation_id,
    };
    if (prior.fingerprint !== fingerprint) {
      this.logger.warn({ event: 'coupon_idempotency_conflict', ...logContext });
      throw new CouponTypeError(
        409,
        'IDEMPOTENCY_KEY_REUSED',
        'Idempotency-Key นี้ถูกใช้กับข้อมูลอื่นแล้ว',
      );
    }
    if (prior.response_status !== 202) {
      this.logger.warn({
        event: 'coupon_idempotency_in_progress',
        ...logContext,
      });
      throw new CouponTypeError(
        409,
        'IDEMPOTENCY_KEY_IN_PROGRESS',
        'คำขอเดิมยังไม่เสร็จ',
      );
    }
    return {
      idempotencyKeyId: prior.id,
      body: acceptedCouponTypeSchema.parse(prior.response_body),
    };
  }

  private async transaction<T>(
    work: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    if (!this.pool) {
      throw new CouponTypeError(
        503,
        'COUPON_ADMISSION_UNAVAILABLE',
        'ยังไม่ได้ตั้งค่าฐานข้อมูลสำหรับคูปอง',
      );
    }
    const client = await this.pool.connect();
    let discard = false;
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error: unknown) {
      try {
        await client.query('ROLLBACK');
      } catch {
        discard = true;
      }
      throw mapDatabaseError(error);
    } finally {
      client.release(discard);
    }
  }
}

function mapDatabaseError(error: unknown): unknown {
  const parsed = databaseErrorSchema.safeParse(error);
  if (!parsed.success) return error;
  const { code, constraint } = parsed.data;
  if (code === '23505' && constraint === 'uq_coupon_type_name') {
    return new CouponTypeError(409, 'NAME_TAKEN', 'ร้านของคุณใช้ชื่อนี้ไปแล้ว');
  }
  if (code === '23514') {
    switch (constraint) {
      case 'trg_coupon_type_merchant_active':
        return merchantNotReady();
      case 'ck_coupon_type_window':
        return validationError('startsAt', 'startsAt ต้องอยู่ก่อน expiresAt');
      case 'ck_coupon_type_expiry':
        return validationError('expiresAt', 'expiresAt ต้องอยู่ในอนาคต');
    }
  }
  return error;
}
