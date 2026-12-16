import { Injectable } from '@nestjs/common';
import { ConfigService } from '@app/config';
import { randomUUID } from 'node:crypto';
import { DataSource, EntityManager, QueryFailedError } from 'typeorm';
import { z } from 'zod';
import { VerifiedToken } from '../../auth/application/ports/token-verifier.port';
import { mockDepositProvider } from '../application/ports/deposit-payments.port';
import {
  DepositError,
  DepositRateLimitedError,
  paymentUnavailable,
  unauthenticatedDeposit,
} from '../application/deposit.error';
import {
  DepositCheckout,
  DepositCreated,
  depositCreatedSchema,
  DepositRequest,
  DepositRepository,
  DepositView,
} from '../application/ports/deposit.repository';
import { depositScope, depositStatuses, satangToBase } from '../domain/deposit';

const savedDepositSchema = z.object({
  fingerprint: z.string(),
  deposit_id: z.string().nullable(),
  response_status: z.number().nullable(),
  response_body: z.unknown(),
});

const depositRowSchema = z.object({
  id: z.string(),
  amount_satang: z.string(),
  amount_base: z.string(),
  status: z.enum(depositStatuses),
  created_at: z.date(),
  confirmed_at: z.date().nullable(),
  minted_at: z.date().nullable(),
  mint_operation_id: z.string().nullable(),
  mint_amount: z.string().nullable(),
  mint_tx_hash: z.string().nullable(),
  mint_block: z.string().nullable(),
  reversal_amount: z.string().nullable(),
  reversal_outcome: z.enum(['BURNED', 'MANUAL_REVIEW']).nullable(),
  reversal_note: z.string().nullable(),
  reversal_created_at: z.date().nullable(),
});

const databaseErrorSchema = z.object({
  code: z.string(),
  constraint: z.string().optional(),
});

@Injectable()
export class PostgresDepositRepository extends DepositRepository {
  constructor(
    private readonly dataSource: DataSource,
    private readonly config: ConfigService,
  ) {
    super();
  }

  async lookup(request: DepositRequest) {
    return this.transaction(async (db) => {
      const merchantId = await this.authorize(db, request.identity);
      const saved = await this.saved(db, depositScope(merchantId), request);
      return { merchantId, saved };
    });
  }

  async create(checkout: DepositCheckout) {
    return this.transaction(async (db) => {
      if (
        (await this.authorize(db, checkout.identity)) !== checkout.merchantId
      ) {
        throw unauthenticatedDeposit();
      }
      const scope = depositScope(checkout.merchantId);
      const reserved = await db.query<unknown[]>(
        `INSERT INTO idempotency_key (id, scope, key, fingerprint, expires_at)
         VALUES ($1, $2, $3, $4, now() + interval '72 hours')
         ON CONFLICT (scope, key) DO NOTHING
         RETURNING id`,
        [
          `ik_${randomUUID()}`,
          scope,
          checkout.idempotencyKey,
          checkout.fingerprint,
        ],
      );
      if (reserved.length === 0) {
        const body = await this.saved(db, scope, checkout);
        if (!body)
          throw new DepositError(
            'DEPOSIT_UNAVAILABLE',
            'Deposit service is unavailable.',
          );
        return { body, replayed: true };
      }

      const { merchantId, depositId, provider, amountSatang } = checkout;
      await this.checkCheckoutRate(db, merchantId);
      const instructions = await checkout.preparePayment();
      const amountBase = satangToBase(amountSatang);
      const inserted = await db.query<unknown[]>(
        `INSERT INTO thb_deposit
           (id, holder_kind, holder_id, provider, provider_ref, amount_satang, amount_base, created_at, expires_at)
         SELECT $1, 'MERCHANT', $2, $3, $4, $5::bigint, $6, stamp.created_at, $7::timestamptz
           FROM (SELECT clock_timestamp() AS created_at) stamp
          WHERE $7::timestamptz > stamp.created_at
         RETURNING id`,
        [
          depositId,
          merchantId,
          provider,
          instructions.reference,
          amountSatang,
          amountBase,
          instructions.expiresAt,
        ],
      );
      if (inserted.length === 0) throw paymentUnavailable();

      const details = {
        depositId,
        amountSatang,
        amountBase,
        expiresAt: instructions.expiresAt.toISOString(),
      };
      let body: DepositCreated;
      if (instructions.status === 'CONFIRMED') {
        if (
          !this.config.mockDepositPaymentsEnabled ||
          provider !== mockDepositProvider
        ) {
          throw paymentUnavailable();
        }
        const webhookId = `wh_mock_${depositId}`;
        await db.query(
          `INSERT INTO psp_webhook
             (id, provider, provider_event_id, event_type, raw_body, signature, signature_ok, processed_at)
           VALUES ($1, $2, $3, 'charge.complete', $4, 'local-mock-confirmation', true, clock_timestamp())`,
          [
            webhookId,
            provider,
            instructions.reference,
            Buffer.from(
              JSON.stringify({ depositId, amountSatang, simulated: true }),
            ),
          ],
        );
        await db.query(
          `UPDATE thb_deposit SET status = 'CONFIRMED', webhook_id = $2, confirmed_at = clock_timestamp()
            WHERE id = $1`,
          [depositId, webhookId],
        );
        body = { ...details, status: 'CONFIRMED', paymentUrl: null };
      } else {
        body = {
          ...details,
          status: 'PENDING_PAYMENT',
          paymentUrl: instructions.url,
        };
      }
      await db.query(
        `UPDATE idempotency_key SET deposit_id = $1, response_status = 201, response_body = $2
         WHERE scope = $3 AND key = $4`,
        [depositId, JSON.stringify(body), scope, checkout.idempotencyKey],
      );
      return { body, replayed: false };
    });
  }

  private async checkCheckoutRate(db: EntityManager, merchantId: string) {
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
      `deposit-checkout-rate:${merchantId}`,
    ]);
    const { limit, windowSeconds } = this.config.depositCheckoutRateLimit;
    const [previous] = await db.query<{ retry_after: number }[]>(
      `SELECT greatest(1, ceil(extract(epoch FROM created_at - statement_timestamp()) + $3::integer))::integer
           AS retry_after
         FROM thb_deposit
        WHERE holder_kind = 'MERCHANT' AND holder_id = $1
          AND created_at > statement_timestamp() - $3::integer * interval '1 second'
        ORDER BY created_at DESC
        LIMIT 1 OFFSET ($2::bigint - 1)`,
      [merchantId, limit, windowSeconds],
    );
    if (previous) throw new DepositRateLimitedError(previous.retry_after);
  }

  async find(
    identity: VerifiedToken,
    depositId: string,
  ): Promise<DepositView | null> {
    return this.transaction(async (db) => {
      const merchantId = await this.authorize(db, identity);
      const rows = await db.query<unknown[]>(
        `SELECT d.id, d.amount_satang, d.amount_base,
                CASE WHEN d.status = 'PENDING_PAYMENT' AND d.expires_at <= statement_timestamp()
                  THEN 'EXPIRED' ELSE d.status END AS status,
                d.created_at, d.confirmed_at, d.minted_at,
                m.operation_id AS mint_operation_id, m.amount_base AS mint_amount,
                m.tx_hash AS mint_tx_hash, m.minted_block AS mint_block,
                r.amount_base AS reversal_amount, r.outcome AS reversal_outcome,
                r.note AS reversal_note, r.created_at AS reversal_created_at
           FROM thb_deposit d
           LEFT JOIN thb_mint m ON m.deposit_id = d.id
           LEFT JOIN deposit_reversal r ON r.deposit_id = d.id
          WHERE d.id = $1 AND d.holder_kind = 'MERCHANT' AND d.holder_id = $2`,
        [depositId, merchantId],
      );
      if (!rows[0]) return null;
      const row = depositRowSchema.parse(rows[0]);
      return {
        depositId: row.id,
        amountSatang: row.amount_satang,
        amountBase: row.amount_base,
        status: row.status,
        createdAt: row.created_at.toISOString(),
        confirmedAt: row.confirmed_at?.toISOString() ?? null,
        mintedAt: row.minted_at?.toISOString() ?? null,
        mint:
          row.mint_operation_id !== null && row.mint_amount !== null
            ? {
                operationId: row.mint_operation_id,
                amountBase: row.mint_amount,
                txHash: row.mint_tx_hash,
                mintedBlock:
                  row.mint_block === null ? null : Number(row.mint_block),
              }
            : null,
        reversal:
          row.reversal_outcome !== null &&
          row.reversal_amount !== null &&
          row.reversal_created_at !== null
            ? {
                amountBase: row.reversal_amount,
                outcome: row.reversal_outcome,
                note: row.reversal_note,
                createdAt: row.reversal_created_at.toISOString(),
              }
            : null,
      };
    });
  }

  private async authorize(
    db: EntityManager,
    { subject, sessionId }: VerifiedToken,
  ) {
    const rows = await db.query<{ merchant_id: string }[]>(
      `SELECT a.merchant_id
         FROM merchant_admin a JOIN auth_session s ON s.merchant_admin_id = a.id
        WHERE a.id = $1 AND s.id = $2 AND s.subject_kind = 'MERCHANT_ADMIN'
          AND a.disabled_at IS NULL AND s.revoked_at IS NULL
          AND s.expires_at > clock_timestamp()
          AND ($3::text IS NULL OR a.merchant_id = $3)
        FOR SHARE OF a, s`,
      [subject.id, sessionId, subject.merchantId ?? null],
    );
    if (!rows[0]) throw unauthenticatedDeposit();
    return rows[0].merchant_id;
  }

  private async saved(
    db: EntityManager,
    scope: string,
    request: DepositRequest,
  ) {
    const rows = await db.query<unknown[]>(
      `SELECT fingerprint, deposit_id, response_status, response_body
         FROM idempotency_key WHERE scope = $1 AND key = $2`,
      [scope, request.idempotencyKey],
    );
    if (!rows[0]) return null;
    const saved = savedDepositSchema.parse(rows[0]);
    if (saved.fingerprint !== request.fingerprint) {
      throw new DepositError(
        'IDEMPOTENCY_KEY_REUSED',
        'This Idempotency-Key already belongs to a different amount.',
      );
    }
    if (!saved.deposit_id || saved.response_status !== 201) {
      throw new DepositError(
        'IDEMPOTENCY_KEY_IN_PROGRESS',
        'This request is still in progress.',
      );
    }
    return depositCreatedSchema.parse(saved.response_body);
  }

  private async transaction<T>(
    work: (db: EntityManager) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.dataSource.transaction('READ COMMITTED', work);
    } catch (error) {
      if (!(error instanceof QueryFailedError)) throw error;
      const parsed = databaseErrorSchema.safeParse(error.driverError);
      if (
        parsed.success &&
        parsed.data.code === '23505' &&
        (parsed.data.constraint === 'uq_deposit_provider_ref' ||
          parsed.data.constraint === 'thb_deposit_pkey')
      ) {
        throw new DepositError(
          'IDEMPOTENCY_KEY_REUSED',
          'A deposit already uses this payment reference.',
        );
      }
      throw new DepositError(
        'DEPOSIT_UNAVAILABLE',
        'Deposit service is unavailable.',
      );
    }
  }
}
