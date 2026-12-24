import {
  BeforeApplicationShutdown,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import { setTimeout as wait } from 'node:timers/promises';
import { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { postgresTransaction } from '../infrastructure/postgres-transaction';
import { WorkerTransaction } from '../runtime/outbox';
import {
  encodeDelistCoupon,
  encodeListCoupon,
  encodeSetApprovalForAll,
  MarketplaceChainPort,
} from './marketplace-chain';
import {
  listCouponStepName,
  listingCreateKind,
  loadListingCreateTarget,
  resolveListingPaymentToken,
  setApprovalStepName,
} from './prepare-listing-create.handler';
import {
  delistCouponStepName,
  listingDeleteKind,
  loadListingDeleteTarget,
} from './prepare-listing-delete.handler';
import { signSellerStep } from './sign-seller-step';

const broadcastCandidateSchema = z.object({
  step_id: z.string(),
  operation_id: z.string(),
  operation_status: z.enum(['PENDING', 'SUBMITTED', 'ORPHANED']),
  step_status: z.enum(['PENDING', 'ORPHANED']),
  signer_address: z.string(),
  raw_tx: z.instanceof(Buffer),
  tx_hash: z.string(),
});

function asWorkerTransaction(client: PoolClient): WorkerTransaction {
  return {
    query: async (sql, parameters = []) =>
      (await client.query<Record<string, unknown>>(sql, [...parameters])).rows,
  };
}

export class ListingCreateCoordinator
  implements
    OnApplicationBootstrap,
    BeforeApplicationShutdown,
    OnApplicationShutdown
{
  private readonly pool: Pool;
  private readonly logger = new Logger(ListingCreateCoordinator.name);
  private readonly stop = new AbortController();
  private running: Promise<void> | undefined;

  constructor(
    databaseUrl: string,
    private readonly chain: MarketplaceChainPort,
    private readonly options: { readonly closeChainOnShutdown?: boolean } = {},
  ) {
    this.pool = new Pool({
      connectionString: databaseUrl,
      connectionTimeoutMillis: 3_000,
      max: 1,
    });
    this.pool.on('error', () =>
      this.logger.warn('Listing coordinator database connection lost'),
    );
  }

  onApplicationBootstrap(): void {
    this.running = this.run();
  }

  async beforeApplicationShutdown(): Promise<void> {
    this.stop.abort();
    await this.running;
  }

  async onApplicationShutdown(): Promise<void> {
    if (this.options.closeChainOnShutdown !== false) {
      this.chain.close();
    }
    await this.pool.end();
  }

  async tick(): Promise<boolean> {
    if (await this.broadcastApprovalStep()) return true;
    if (await this.signListCouponStep()) return true;
    if (await this.broadcastListCouponStep()) return true;
    if (await this.broadcastDelistCouponStep()) return true;
    return false;
  }

  private async run(): Promise<void> {
    const signal = this.stop.signal;
    while (!signal.aborted) {
      let delayMs = 250;
      try {
        const progressed = await this.tick();
        if (progressed) continue;
      } catch (error: unknown) {
        delayMs = 2_000;
        this.logger.warn({
          event: 'listing_create_coordinator_retry',
          error: error instanceof Error ? error.name : 'UnknownError',
        });
      }
      await wait(delayMs, undefined, { signal }).catch((error: unknown) => {
        if (!signal.aborted) throw error;
      });
    }
  }

  private broadcastApprovalStep(): Promise<boolean> {
    return postgresTransaction(this.pool, async (client) => {
      const { rows } = await client.query(
        `SELECT s.id AS step_id,
                s.operation_id,
                o.status AS operation_status,
                s.status AS step_status,
                s.signer_address,
                s.raw_tx,
                s.tx_hash
           FROM operation_step s
           JOIN operation o ON o.id = s.operation_id
           JOIN signer ON signer.address = s.signer_address AND signer.enabled
          WHERE o.kind = $1
            AND o.status IN ('PENDING', 'ORPHANED')
            AND s.step_index = 1
            AND s.name = $2
            AND s.status = o.status
            AND s.raw_tx IS NOT NULL
            AND s.tx_hash IS NOT NULL
          ORDER BY s.signer_address, s.nonce
          LIMIT 1
          FOR UPDATE OF o, s SKIP LOCKED`,
        [listingCreateKind, setApprovalStepName],
      );
      if (rows.length === 0) return false;

      const candidate = broadcastCandidateSchema.parse(rows[0]);
      const target = await loadListingCreateTarget(
        asWorkerTransaction(client),
        candidate.operation_id,
        this.chain.couponAddress,
      );
      if (candidate.signer_address.toLowerCase() !== target.wallet_address) {
        throw new Error('Approval step signer does not match seller wallet.');
      }

      const expectedData = encodeSetApprovalForAll(
        this.chain.marketplaceAddress,
      );
      await this.chain.broadcastStep({
        raw: candidate.raw_tx,
        hash: candidate.tx_hash,
        from: target.wallet_address,
        to: this.chain.couponAddress,
        expectedData,
      });

      await client.query(
        `UPDATE operation_step
            SET status = 'SUBMITTED',
                submitted_at = coalesce(submitted_at, clock_timestamp())
          WHERE id = $1`,
        [candidate.step_id],
      );
      await client.query(
        `SELECT set_config('app.operation_actor', 'SYSTEM', true),
                set_config('app.operation_event_tx_hash', $1, true),
                set_config('app.operation_event_metadata', $2, true)`,
        [
          candidate.tx_hash,
          JSON.stringify({ stepName: setApprovalStepName, stepIndex: 1 }),
        ],
      );
      await client.query(
        `UPDATE operation SET status = 'SUBMITTED' WHERE id = $1`,
        [candidate.operation_id],
      );

      this.logger.log({
        event: 'listing_approval_submitted',
        operationId: candidate.operation_id,
        txHash: candidate.tx_hash,
      });
      return true;
    });
  }

  private signListCouponStep(): Promise<boolean> {
    return postgresTransaction(this.pool, async (client) => {
      const { rows } = await client.query<{ operation_id: string }>(
        `SELECT o.id AS operation_id
           FROM operation o
           JOIN listing l ON l.id = o.subject_id
           JOIN operation_step s1
             ON s1.operation_id = o.id AND s1.step_index = 1 AND s1.name = $2
           JOIN operation_step s2
             ON s2.operation_id = o.id AND s2.step_index = 2 AND s2.name = $3
          WHERE o.kind = $1
            AND o.status = 'SUBMITTED'
            AND l.status = 'PENDING'
            AND s1.status = 'FINALIZED'
            AND s2.status = 'PENDING'
            AND s2.raw_tx IS NULL
            AND s2.tx_hash IS NULL
          ORDER BY o.created_at, o.id
          LIMIT 1
          FOR UPDATE OF o, s2, l SKIP LOCKED`,
        [listingCreateKind, setApprovalStepName, listCouponStepName],
      );
      if (rows.length === 0) return false;

      const db = asWorkerTransaction(client);
      const target = await loadListingCreateTarget(
        db,
        rows[0].operation_id,
        this.chain.couponAddress,
      );
      if (
        target.step1_status !== 'FINALIZED' ||
        target.step2_status !== 'PENDING' ||
        target.step2_signed
      ) {
        return false;
      }

      const paymentToken = await resolveListingPaymentToken(target, this.chain);
      const signed = await signSellerStep(
        db,
        {
          stepId: target.step2_id,
          sellerWalletAddress: target.wallet_address,
          walletKeyRef: target.wallet_key_ref,
        },
        this.chain,
        (nonce, keyRef) =>
          this.chain.signListCoupon({
            sellerAddress: target.wallet_address,
            typeId: BigInt(target.chain_type_id),
            amount: BigInt(target.quantity),
            pricePerUnit: BigInt(target.unit_price),
            paymentToken,
            nonce,
            keyRef,
          }),
      );

      this.logger.log({
        event: 'listing_create_step2_signed',
        operationId: target.operation_id,
        txHash: signed.txHash,
      });
      return true;
    });
  }

  private broadcastListCouponStep(): Promise<boolean> {
    return postgresTransaction(this.pool, async (client) => {
      const { rows } = await client.query(
        `SELECT s2.id AS step_id,
                s2.operation_id,
                o.status AS operation_status,
                s2.status AS step_status,
                s2.signer_address,
                s2.raw_tx,
                s2.tx_hash
           FROM operation_step s2
           JOIN operation o ON o.id = s2.operation_id
           JOIN operation_step s1
             ON s1.operation_id = o.id AND s1.step_index = 1 AND s1.name = $2
           JOIN signer ON signer.address = s2.signer_address AND signer.enabled
          WHERE o.kind = $1
            AND o.status IN ('SUBMITTED', 'ORPHANED')
            AND s1.status = 'FINALIZED'
            AND s2.step_index = 2
            AND s2.name = $3
            AND s2.status IN ('PENDING', 'ORPHANED')
            AND s2.raw_tx IS NOT NULL
            AND s2.tx_hash IS NOT NULL
          ORDER BY s2.signer_address, s2.nonce
          LIMIT 1
          FOR UPDATE OF o, s2 SKIP LOCKED`,
        [listingCreateKind, setApprovalStepName, listCouponStepName],
      );
      if (rows.length === 0) return false;

      const candidate = broadcastCandidateSchema.parse(rows[0]);
      const target = await loadListingCreateTarget(
        asWorkerTransaction(client),
        candidate.operation_id,
        this.chain.couponAddress,
      );
      if (candidate.signer_address.toLowerCase() !== target.wallet_address) {
        throw new Error('listCoupon step signer does not match seller wallet.');
      }

      const paymentToken = await resolveListingPaymentToken(target, this.chain);
      const expectedData = encodeListCoupon(
        {
          typeId: BigInt(target.chain_type_id),
          amount: BigInt(target.quantity),
          pricePerUnit: BigInt(target.unit_price),
          paymentToken,
        },
        this.chain.marketplaceAbiName,
      );

      await this.chain.broadcastStep({
        raw: candidate.raw_tx,
        hash: candidate.tx_hash,
        from: target.wallet_address,
        to: this.chain.marketplaceAddress,
        expectedData,
      });

      await client.query(
        `UPDATE operation_step
            SET status = 'SUBMITTED',
                submitted_at = coalesce(submitted_at, clock_timestamp())
          WHERE id = $1`,
        [candidate.step_id],
      );
      if (candidate.operation_status === 'ORPHANED') {
        await client.query(
          `SELECT set_config('app.operation_actor', 'SYSTEM', true),
                  set_config('app.operation_event_tx_hash', $1, true),
                  set_config('app.operation_event_metadata', $2, true)`,
          [
            candidate.tx_hash,
            JSON.stringify({ stepName: listCouponStepName, stepIndex: 2 }),
          ],
        );
        await client.query(
          `UPDATE operation SET status = 'SUBMITTED' WHERE id = $1`,
          [candidate.operation_id],
        );
      }

      this.logger.log({
        event: 'listing_create_submitted',
        operationId: candidate.operation_id,
        txHash: candidate.tx_hash,
      });
      return true;
    });
  }

  private broadcastDelistCouponStep(): Promise<boolean> {
    return postgresTransaction(this.pool, async (client) => {
      const { rows } = await client.query(
        `SELECT s.id AS step_id,
                s.operation_id,
                o.status AS operation_status,
                s.status AS step_status,
                s.signer_address,
                s.raw_tx,
                s.tx_hash
           FROM operation_step s
           JOIN operation o ON o.id = s.operation_id
           JOIN signer ON signer.address = s.signer_address AND signer.enabled
          WHERE o.kind = $1
            AND o.status IN ('PENDING', 'ORPHANED')
            AND s.step_index = 1
            AND s.name = $2
            AND s.status = o.status
            AND s.raw_tx IS NOT NULL
            AND s.tx_hash IS NOT NULL
          ORDER BY s.signer_address, s.nonce
          LIMIT 1
          FOR UPDATE OF o, s SKIP LOCKED`,
        [listingDeleteKind, delistCouponStepName],
      );
      if (rows.length === 0) return false;

      const candidate = broadcastCandidateSchema.parse(rows[0]);
      const target = await loadListingDeleteTarget(
        asWorkerTransaction(client),
        candidate.operation_id,
        this.chain.marketplaceAddress,
      );
      if (candidate.signer_address.toLowerCase() !== target.wallet_address) {
        throw new Error(
          'delistCoupon step signer does not match seller wallet.',
        );
      }

      const expectedData = encodeDelistCoupon(
        BigInt(target.chain_listing_id),
        this.chain.marketplaceAbiName,
      );
      await this.chain.broadcastStep({
        raw: candidate.raw_tx,
        hash: candidate.tx_hash,
        from: target.wallet_address,
        to: this.chain.marketplaceAddress,
        expectedData,
      });

      await client.query(
        `UPDATE operation_step
            SET status = 'SUBMITTED',
                submitted_at = coalesce(submitted_at, clock_timestamp())
          WHERE id = $1`,
        [candidate.step_id],
      );
      await client.query(
        `SELECT set_config('app.operation_actor', 'SYSTEM', true),
                set_config('app.operation_event_tx_hash', $1, true),
                set_config('app.operation_event_metadata', $2, true)`,
        [
          candidate.tx_hash,
          JSON.stringify({ stepName: delistCouponStepName, stepIndex: 1 }),
        ],
      );
      await client.query(
        `UPDATE operation SET status = 'SUBMITTED' WHERE id = $1`,
        [candidate.operation_id],
      );

      this.logger.log({
        event: 'listing_delete_submitted',
        operationId: candidate.operation_id,
        txHash: candidate.tx_hash,
      });
      return true;
    });
  }
}
