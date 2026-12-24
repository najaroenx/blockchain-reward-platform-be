import { Injectable } from '@nestjs/common';
import { ConfigService } from '@app/config';
import { HashPrefix, recordId } from '../../common/hash.util';
import { IdempotencyService } from '../../idempotency/idempotency.service';
import { DataSource, EntityManager, QueryFailedError } from 'typeorm';
import { z } from 'zod';
import { AdminSessionAuthorizer } from '../../auth/infrastructure/admin-session-authorizer';
import { VerifiedToken } from '../../auth/application/ports/token-verifier.port';
import {
  DepositError,
  DepositRateLimitedError,
} from '../application/deposit.error';
import {
  ManualDeposit,
  DepositRequest,
  DepositRepository,
  DepositView,
} from '../application/ports/deposit.repository';
import { depositStatuses, satangToBaht, satangToBase } from '../domain/deposit';

const depositRowSchema = z.object({
  id: z.string(),
  holder_id: z.string(),
  confirmed_by: z.string().nullable(),
  provider_ref: z.string(),
  checked_at: z.date().nullable(),
  rejection: z.string().nullable(),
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

@Injectable()
export class PostgresDepositRepository extends DepositRepository {
  constructor(
    private readonly dataSource: DataSource,
    private readonly config: ConfigService,
    private readonly idempotency: IdempotencyService,
    private readonly sessions: AdminSessionAuthorizer,
  ) {
    super();
  }

  async create(request: DepositRequest) {
    const { merchantId, amountSatang, identity } = request;
    return this.withDatabaseErrors(async () => {
      const result = await this.idempotency.execute(
        {
          scope: request.scope,
          key: request.idempotencyKey,
          fingerprint: request.fingerprint,
          expiresAt: request.expiresAt,
          authorize: (db) => this.sessions.requirePlatformAdmin(db, identity),
        },
        async (db) => {
          const { min, max } = this.config.depositLimits;
          if (BigInt(amountSatang) < min || BigInt(amountSatang) > max)
            throw new DepositError(
              'VALIDATION_FAILED',
              `Amount must be between ${satangToBaht(min)} and ${satangToBaht(
                max,
              )} THB.`,
            );
          const [merchant] = await db.query<{ status: string }[]>(
            'SELECT status FROM merchant WHERE id=$1 FOR SHARE',
            [merchantId],
          );
          if (!merchant)
            throw new DepositError('MERCHANT_NOT_FOUND', 'Merchant not found.');
          if (merchant.status !== 'ACTIVE')
            throw new DepositError('FORBIDDEN', 'Merchant must be active.');
          await this.checkDepositRate(db, merchantId);
          const depositId = recordId(HashPrefix.DEPOSIT);
          const amountBase = satangToBase(amountSatang);
          const [row] = await db.query<{ confirmed_at: Date }[]>(
            `INSERT INTO thb_deposit(id,holder_kind,holder_id,provider,provider_ref,amount_satang,amount_base,status,confirmed_by,confirmed_at,created_at)
           VALUES ($1,'MERCHANT',$2,'manual',$1,$3,$4,'CONFIRMED',$5,statement_timestamp(),statement_timestamp())
           RETURNING confirmed_at`,
            [
              depositId,
              merchantId,
              amountSatang,
              amountBase,
              identity.subject.id,
            ],
          );
          const responseBody: ManualDeposit = {
            depositId,
            merchantId,
            amountSatang,
            amountBase,
            status: 'CONFIRMED',
            confirmedAt: row.confirmed_at.toISOString(),
          };
          return { depositId, responseStatus: 201, responseBody };
        },
      );
      return {
        body: result.responseBody as ManualDeposit,
        replayed: result.replay,
      };
    });
  }

  private async checkDepositRate(db: EntityManager, merchantId: string) {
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
    return this.withDatabaseErrors(() =>
      this.dataSource.transaction(async (db) => {
        const scope = await this.sessions.merchantScope(db, identity);
        const rows = await db.query<unknown[]>(
          `SELECT d.id,d.holder_id,d.confirmed_by,d.provider_ref,v.checked_at,v.rejection, d.amount_satang, d.amount_base,
                CASE WHEN d.status = 'PENDING_PAYMENT' AND d.expires_at <= statement_timestamp()
                  THEN 'EXPIRED' ELSE d.status END AS status,
                d.created_at, d.confirmed_at, d.minted_at,
                m.operation_id AS mint_operation_id, m.amount_base AS mint_amount,
                m.tx_hash AS mint_tx_hash, m.minted_block AS mint_block,
                r.amount_base AS reversal_amount, r.outcome AS reversal_outcome,
                r.note AS reversal_note, r.created_at AS reversal_created_at
           FROM thb_deposit d
           LEFT JOIN deposit_verification v ON v.deposit_id=d.id
           LEFT JOIN thb_mint m ON m.deposit_id = d.id
           LEFT JOIN deposit_reversal r ON r.deposit_id = d.id
          WHERE d.id = $1 AND d.holder_kind = 'MERCHANT' AND ($2::boolean OR d.holder_id = $3)`,
          [
            depositId,
            scope.allMerchants,
            scope.allMerchants === false ? scope.merchantId : null,
          ],
        );
        if (!rows[0]) return null;
        const row = depositRowSchema.parse(rows[0]);
        return {
          depositId: row.id,
          ...(scope.allMerchants && row.checked_at
            ? {
                verification: {
                  operatorId: row.confirmed_by,
                  merchantId: row.holder_id,
                  reference: row.provider_ref,
                  checkedAt: row.checked_at.toISOString(),
                  rejection: row.rejection,
                },
              }
            : {}),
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
      }),
    );
  }

  private async withDatabaseErrors<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (!(error instanceof QueryFailedError)) throw error;
      throw new DepositError(
        'DEPOSIT_UNAVAILABLE',
        'Deposit service is unavailable.',
      );
    }
  }
}
