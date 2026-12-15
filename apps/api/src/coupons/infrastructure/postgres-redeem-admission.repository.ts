import { Injectable } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { DataSource, EntityManager } from 'typeorm';
import { z } from 'zod';
import { VerifiedToken } from '../../auth/application/ports/token-verifier.port';
import {
  RedeemAccepted,
  redeemAcceptedSchema,
  RedeemAdmission,
  RedeemAdmissionRepository,
} from '../application/ports/redeem-admission.repository';
import {
  RedeemAdmissionError,
  walletForbidden,
} from '../application/redeem-admission.error';
import { redeemAmount } from '../domain/redeem-type';

const merchantWalletSql = `
  SELECT m.id AS "ownerId", lower(w.address) AS address
    FROM auth_session s
    JOIN merchant_admin a ON a.id = s.merchant_admin_id
    JOIN merchant m ON m.id = a.merchant_id
    JOIN wallet w ON w.owner_kind = 'MERCHANT' AND w.owner_id = m.id
   WHERE s.id = $1 AND s.subject_kind = 'MERCHANT_ADMIN' AND a.id = $2
     AND ($3::text IS NULL OR m.id = $3) AND a.disabled_at IS NULL
     AND m.status = 'ACTIVE' AND s.revoked_at IS NULL
     AND s.expires_at > clock_timestamp() AND w.status = 'LIVE'
     AND w.address ~ '^0x[0-9a-fA-F]{40}$' AND w.address <> '0x' || repeat('0', 40)
   FOR SHARE OF s, a, m, w
`;

const customerWalletSql = `
  SELECT c.id AS "ownerId", lower(w.address) AS address
    FROM auth_session s
    JOIN customer c ON c.id = s.customer_id
    JOIN wallet w ON w.owner_kind = 'CUSTOMER' AND w.owner_id = c.id
   WHERE s.id = $1 AND s.subject_kind = 'CUSTOMER' AND c.id = $2
     AND c.disabled_at IS NULL AND c.status = 'ACTIVE' AND s.revoked_at IS NULL
     AND s.expires_at > clock_timestamp() AND w.status = 'LIVE'
     AND w.address ~ '^0x[0-9a-fA-F]{40}$' AND w.address <> '0x' || repeat('0', 40)
   FOR SHARE OF s, c, w
`;

const walletSchema = z.object({ ownerId: z.string(), address: z.string() });
const typeSchema = z.object({ coupon_type_id: z.string() });
const savedRequestSchema = z.object({
  fingerprint: z.string(),
  response_status: z.number().nullable(),
  response_body: z.unknown(),
});

@Injectable()
export class PostgresRedeemAdmissionRepository extends RedeemAdmissionRepository {
  constructor(private readonly dataSource: DataSource) {
    super();
  }

  async admit({
    identity,
    deployment,
    typeId,
    idempotencyKey,
  }: RedeemAdmission) {
    return this.dataSource.transaction('READ COMMITTED', async (db) => {
      const wallet = await this.resolveWallet(db, identity);
      const scope = `user:${identity.subject.kind}:${identity.subject.id}:POST:/v1/coupons/redeem`;
      const context = {
        amount: redeemAmount,
        chainId: deployment.chainId,
        couponContractAddress: deployment.couponContractAddress,
        typeId,
        walletAddress: wallet.address,
      };
      const fingerprint =
        '0x' +
        createHash('sha256').update(JSON.stringify(context)).digest('hex');
      const reserved = await db.query<unknown[]>(
        `INSERT INTO idempotency_key (id, scope, key, fingerprint, expires_at)
         VALUES ($1, $2, $3, $4, now() + interval '72 hours')
         ON CONFLICT (scope, key) DO NOTHING
         RETURNING id`,
        [`ik_${randomUUID()}`, scope, idempotencyKey, fingerprint],
      );
      if (reserved.length === 0) {
        return this.replay(db, scope, idempotencyKey, fingerprint);
      }

      const matches = await db.query<unknown[]>(
        `SELECT coupon_type_id FROM coupon_type_chain
          WHERE contract_address = $1 AND chain_type_id = $2
          FOR SHARE`,
        [deployment.couponContractAddress, typeId],
      );
      if (matches.length === 0) {
        throw new RedeemAdmissionError(
          'COUPON_TYPE_NOT_FOUND',
          'Coupon type not found in the configured deployment.',
        );
      }
      const { coupon_type_id: couponTypeId } = typeSchema.parse(matches[0]);
      const operationId = `op_${randomUUID()}`;
      const payload = JSON.stringify({ method: 'redeemFrom', ...context });
      await db.query("SELECT set_config('app.operation_actor', $1, true)", [
        identity.subject.kind,
      ]);
      await db.query(
        `INSERT INTO operation (id, actor_scope, kind, subject_id, payload)
         VALUES ($1, $2, 'COUPON_REDEEM', $3, $4)`,
        [operationId, wallet.actorScope, couponTypeId, payload],
      );
      await db.query(
        `INSERT INTO operation_step (id, operation_id, step_index, name)
         VALUES ($1, $2, 1, 'redeemFrom')`,
        [`st_${randomUUID()}`, operationId],
      );
      await db.query(
        `INSERT INTO outbox (id, operation_id, topic, payload)
         VALUES ($1, $2, 'coupon.redeem.v1', $3)`,
        [`obx_${randomUUID()}`, operationId, payload],
      );
      const body: RedeemAccepted = {
        operationId,
        status: 'PENDING',
        typeId,
        amount: redeemAmount,
      };
      await db.query(
        `UPDATE idempotency_key SET operation_id = $1, response_status = 202, response_body = $2
         WHERE scope = $3 AND key = $4`,
        [operationId, JSON.stringify(body), scope, idempotencyKey],
      );
      return body;
    });
  }

  private async resolveWallet(
    db: EntityManager,
    { subject, sessionId }: VerifiedToken,
  ) {
    const isMerchant = subject.kind === 'MERCHANT_ADMIN';
    const rows = await db.query<unknown[]>(
      isMerchant ? merchantWalletSql : customerWalletSql,
      isMerchant
        ? [sessionId, subject.id, subject.merchantId ?? null]
        : [sessionId, subject.id],
    );
    if (rows.length === 0) throw walletForbidden();
    const wallet = walletSchema.parse(rows[0]);
    return {
      address: wallet.address,
      actorScope: `${isMerchant ? 'merchant' : 'customer'}:${wallet.ownerId}`,
    };
  }

  private async replay(
    db: EntityManager,
    scope: string,
    key: string,
    fingerprint: string,
  ) {
    const rows = await db.query<unknown[]>(
      `SELECT fingerprint, response_status, response_body FROM idempotency_key
       WHERE scope = $1 AND key = $2`,
      [scope, key],
    );
    const saved = savedRequestSchema.parse(rows[0]);
    if (saved.fingerprint !== fingerprint) {
      throw new RedeemAdmissionError(
        'IDEMPOTENCY_KEY_REUSED',
        'This Idempotency-Key already belongs to a different request.',
      );
    }
    if (saved.response_status !== 202) {
      throw new RedeemAdmissionError(
        'IDEMPOTENCY_KEY_IN_PROGRESS',
        'This request is still in progress.',
      );
    }
    return redeemAcceptedSchema.parse(saved.response_body);
  }
}
