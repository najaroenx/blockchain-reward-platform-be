import { hexlify, Transaction, ZeroAddress } from 'ethers';
import { PoolClient } from 'pg';
import { z } from 'zod';
import { ContractAbi, contractInterfaces, decodeLog } from '../decode/decode';
import { ChainChanged, ChainLog, ChainReader } from '../reader/chain-reader';
import { assertIndexerLease, indexerTransaction } from '../reader/lease';
import { storeChainLog } from '../reader/reader.store';
import { address, IndexerSettings } from '../reader/settings';
import { ProjectorRejected } from './registry';

type MarketplaceAbiName = 'Marketplace' | 'MarketplaceUpgradeable';

export interface ListingProjectorDeployment {
  readonly marketplaceAddress: string;
  readonly marketplaceAbiName: MarketplaceAbiName;
  readonly couponAddress: string;
  readonly configuredThbAddress?: string;
}

export function resolveListingProjectorDeployment(
  settings: IndexerSettings,
): ListingProjectorDeployment | undefined {
  const marketplaceAbiName: MarketplaceAbiName =
    settings.MARKETPLACE_CONTRACT_ABI ??
    (settings.INDEXER_CONTRACT_ABI === 'MarketplaceUpgradeable'
      ? 'MarketplaceUpgradeable'
      : 'Marketplace');

  const marketplaceAddress =
    settings.MARKETPLACE_CONTRACT_ADDRESS ??
    (settings.INDEXER_CONTRACT_ABI === 'Marketplace' ||
    settings.INDEXER_CONTRACT_ABI === 'MarketplaceUpgradeable'
      ? settings.INDEXER_CONTRACT_ADDRESS
      : undefined);

  const couponAddress =
    settings.COUPON_CONTRACT_ADDRESS ??
    settings.INDEXER_MARKETPLACE_COUPON_ADDRESS ??
    (settings.INDEXER_CONTRACT_ABI === 'Coupon'
      ? settings.INDEXER_CONTRACT_ADDRESS
      : undefined);

  if (!marketplaceAddress || !couponAddress) {
    return undefined;
  }

  return {
    marketplaceAddress,
    marketplaceAbiName,
    couponAddress,
    configuredThbAddress: settings.THB_CONTRACT_ADDRESS,
  };
}

const uintString = z.string().regex(/^(0|[1-9][0-9]{0,77})$/);

const pendingReceiptStepSchema = z.object({
  step_id: z.string(),
  step_index: z.coerce.number().int().positive(),
  step_name: z.string(),
  step_status: z.enum(['SUBMITTED', 'ORPHANED']),
  tx_hash: z.string(),
  signer_address: z.string(),
  raw_tx: z.instanceof(Buffer),
  operation_id: z.string(),
  operation_kind: z.enum(['LISTING_CREATE', 'LISTING_DELETE']),
  operation_status: z.enum(['SUBMITTED', 'ORPHANED']),
  listing_id: z.string(),
  listing_status: z.string(),
  unit_price: uintString,
  quantity: z.coerce.number().int().min(1).max(500),
  wallet_address: address,
  chain_type_id: uintString,
  payment_kind: z.enum(['THB', 'POINT']),
  point_token_address: address.nullable(),
  chain_listing_id: uintString.nullable(),
  step1_status: z.string().nullable(),
});

type PendingReceiptStep = z.infer<typeof pendingReceiptStepSchema>;

export function requireEventTopic(
  abi: (typeof contractInterfaces)[keyof typeof contractInterfaces],
  eventName: string,
): string {
  const event = abi.getEvent(eventName);
  if (!event) {
    throw new Error(`Contract ABI is missing event ${eventName}`);
  }
  return event.topicHash;
}

const approvalTopic = requireEventTopic(
  contractInterfaces.Coupon,
  'ApprovalForAll',
);

async function readMarketplaceLinksAtBlock(
  chain: ChainReader,
  deployment: ListingProjectorDeployment,
  blockHash: string,
  signal: AbortSignal,
): Promise<{ couponAddress: string; thbAddress: string }> {
  const abi = contractInterfaces[deployment.marketplaceAbiName];
  const [couponEncoded, thbEncoded] = await Promise.all([
    chain.callAt(
      deployment.marketplaceAddress,
      abi.encodeFunctionData('couponContract'),
      blockHash,
      signal,
    ),
    chain.callAt(
      deployment.marketplaceAddress,
      abi.encodeFunctionData('thbToken'),
      blockHash,
      signal,
    ),
  ]);
  const linkedCoupon = address.parse(
    String(abi.decodeFunctionResult('couponContract', couponEncoded)[0]),
  );
  const linkedThb = address.parse(
    String(abi.decodeFunctionResult('thbToken', thbEncoded)[0]),
  );
  if (linkedCoupon !== deployment.couponAddress) {
    throw new ChainChanged(
      'Marketplace does not link to the configured Coupon contract',
    );
  }
  if (
    deployment.configuredThbAddress &&
    linkedThb !== deployment.configuredThbAddress
  ) {
    throw new ChainChanged(
      'Marketplace does not link to the configured THB contract',
    );
  }
  return { couponAddress: linkedCoupon, thbAddress: linkedThb };
}

function verifyApprovalReceiptAndTx(
  step: PendingReceiptStep,
  receiptLogs: readonly ChainLog[],
  deployment: ListingProjectorDeployment,
  chainId: number,
): ChainLog {
  const tx = Transaction.from(hexlify(step.raw_tx));
  const call = contractInterfaces.Coupon.parseTransaction({
    data: tx.data,
    value: tx.value,
  });
  if (
    tx.hash?.toLowerCase() !== step.tx_hash ||
    tx.chainId !== BigInt(chainId) ||
    tx.to?.toLowerCase() !== deployment.couponAddress ||
    tx.value !== 0n ||
    tx.from?.toLowerCase() !== step.signer_address.toLowerCase() ||
    step.signer_address.toLowerCase() !== step.wallet_address ||
    call?.name !== 'setApprovalForAll' ||
    String(call.args[0]).toLowerCase() !== deployment.marketplaceAddress ||
    call.args[1] !== true
  ) {
    throw new ProjectorRejected('projector_listing_approval_tx_mismatch');
  }

  const matches = receiptLogs.filter(
    (log) =>
      log.address === deployment.couponAddress &&
      log.topics[0] === approvalTopic,
  );
  if (matches.length !== 1) {
    throw new ProjectorRejected('projector_listing_approval_missing_event');
  }
  const [log] = matches;
  const parsed = contractInterfaces.Coupon.parseLog({
    topics: log.topics,
    data: log.data,
  });
  if (!parsed || parsed.name !== 'ApprovalForAll') {
    throw new ProjectorRejected('projector_listing_approval_decode_failed');
  }
  const account = String(parsed.args.account).toLowerCase();
  const operator = String(parsed.args.operator).toLowerCase();
  const approved = Boolean(parsed.args.approved);
  if (
    account !== step.wallet_address ||
    operator !== deployment.marketplaceAddress ||
    !approved
  ) {
    throw new ProjectorRejected('projector_listing_approval_args_mismatch');
  }

  return log;
}

function verifyListCouponReceiptAndTx(
  step: PendingReceiptStep,
  receiptLogs: readonly ChainLog[],
  deployment: ListingProjectorDeployment,
  expectedPaymentToken: string,
  chainId: number,
): { log: ChainLog; chainListingId: string } {
  const abi = contractInterfaces[deployment.marketplaceAbiName];
  const listedTopic = requireEventTopic(abi, 'CouponListed');
  const tx = Transaction.from(hexlify(step.raw_tx));
  const call = abi.parseTransaction({
    data: tx.data,
    value: tx.value,
  });

  if (
    step.step1_status !== 'FINALIZED' ||
    tx.hash?.toLowerCase() !== step.tx_hash ||
    tx.chainId !== BigInt(chainId) ||
    tx.to?.toLowerCase() !== deployment.marketplaceAddress ||
    tx.value !== 0n ||
    tx.from?.toLowerCase() !== step.signer_address.toLowerCase() ||
    step.signer_address.toLowerCase() !== step.wallet_address ||
    call?.name !== 'listCoupon' ||
    call.args[0].toString() !== step.chain_type_id ||
    call.args[1].toString() !== String(step.quantity) ||
    call.args[2].toString() !== step.unit_price ||
    String(call.args[3]).toLowerCase() !== expectedPaymentToken
  ) {
    throw new ProjectorRejected('projector_listing_create_tx_mismatch');
  }

  const matches = receiptLogs.filter(
    (log) =>
      log.address === deployment.marketplaceAddress &&
      log.topics[0] === listedTopic,
  );
  if (matches.length !== 1) {
    throw new ProjectorRejected('projector_listing_create_missing_event');
  }
  const [log] = matches;
  const parsed = abi.parseLog({
    topics: log.topics,
    data: log.data,
  });
  if (!parsed || parsed.name !== 'CouponListed') {
    throw new ProjectorRejected('projector_listing_create_decode_failed');
  }

  const chainListingId = uintString.parse(parsed.args.listingId.toString());
  const typeId = parsed.args.typeId.toString();
  const seller = String(parsed.args.seller).toLowerCase();
  const amount = parsed.args.amount.toString();
  const pricePerUnit = parsed.args.pricePerUnit.toString();
  const paymentToken = String(parsed.args.paymentToken).toLowerCase();

  if (
    typeId !== step.chain_type_id ||
    seller !== step.wallet_address ||
    amount !== String(step.quantity) ||
    pricePerUnit !== step.unit_price ||
    paymentToken !== expectedPaymentToken ||
    paymentToken === ZeroAddress
  ) {
    throw new ProjectorRejected('projector_listing_create_args_mismatch');
  }

  return { log, chainListingId };
}

function verifyDelistCouponReceiptAndTx(
  step: PendingReceiptStep,
  receiptLogs: readonly ChainLog[],
  deployment: ListingProjectorDeployment,
  chainId: number,
): { log: ChainLog; chainListingId: string } {
  const abi = contractInterfaces[deployment.marketplaceAbiName];
  const delistedTopic = requireEventTopic(abi, 'CouponDelisted');
  const tx = Transaction.from(hexlify(step.raw_tx));
  const call = abi.parseTransaction({
    data: tx.data,
    value: tx.value,
  });

  if (
    !step.chain_listing_id ||
    tx.hash?.toLowerCase() !== step.tx_hash ||
    tx.chainId !== BigInt(chainId) ||
    tx.to?.toLowerCase() !== deployment.marketplaceAddress ||
    tx.value !== 0n ||
    tx.from?.toLowerCase() !== step.signer_address.toLowerCase() ||
    step.signer_address.toLowerCase() !== step.wallet_address ||
    call?.name !== 'delistCoupon' ||
    call.args[0].toString() !== step.chain_listing_id
  ) {
    throw new ProjectorRejected('projector_listing_delete_tx_mismatch');
  }

  const matches = receiptLogs.filter(
    (log) =>
      log.address === deployment.marketplaceAddress &&
      log.topics[0] === delistedTopic,
  );
  if (matches.length !== 1) {
    throw new ProjectorRejected('projector_listing_delete_missing_event');
  }
  const [log] = matches;
  const parsed = abi.parseLog({
    topics: log.topics,
    data: log.data,
  });
  if (!parsed || parsed.name !== 'CouponDelisted') {
    throw new ProjectorRejected('projector_listing_delete_decode_failed');
  }

  const chainListingId = uintString.parse(parsed.args.listingId.toString());
  const seller = String(parsed.args.seller).toLowerCase();
  if (
    chainListingId !== step.chain_listing_id ||
    seller !== step.wallet_address
  ) {
    throw new ProjectorRejected('projector_listing_delete_args_mismatch');
  }

  return { log, chainListingId };
}

export async function storeAndLinkEvent(
  client: PoolClient,
  log: ChainLog,
  blockTimestamp: Date,
  abiName: ContractAbi,
  expectedEventName: string,
  operationId: string,
): Promise<string> {
  await storeChainLog(client, log, blockTimestamp, abiName);

  const decoded = decodeLog(abiName, log.topics, log.data);
  if (decoded.status !== 'DECODED' || decoded.name !== expectedEventName) {
    throw new ProjectorRejected(`projector_${expectedEventName}_decode_failed`);
  }

  // If an earlier reader-only pass stored UNPROCESSED, decode first before setting applied_at.
  await client.query(
    `UPDATE chain_event
        SET event_name = $3,
            args = $4::json,
            decode_status = 'DECODED'
      WHERE tx_hash = $1 AND log_index = $2
        AND orphaned_at IS NULL AND applied_at IS NULL AND decode_status = 'UNPROCESSED'`,
    [
      log.transactionHash,
      log.logIndex,
      decoded.name,
      JSON.stringify(decoded.args),
    ],
  );

  const linked = await client.query<{ id: string }>(
    `UPDATE chain_event
        SET operation_id = $3,
            applied_at = coalesce(applied_at, now())
      WHERE tx_hash = $1 AND log_index = $2
        AND orphaned_at IS NULL
        AND decode_status = 'DECODED'
        AND event_name = $4
        AND (operation_id IS NULL OR operation_id = $3)
      RETURNING id`,
    [log.transactionHash, log.logIndex, operationId, expectedEventName],
  );
  if (linked.rowCount !== 1) {
    throw new ProjectorRejected(
      `projector_${expectedEventName}_event_conflict`,
    );
  }
  return linked.rows[0].id;
}

async function revertListingOperationAtFinality(
  client: PoolClient,
  step: PendingReceiptStep,
  blockNumber: number,
): Promise<void> {
  if (step.step_status === 'ORPHANED') {
    await client.query(
      `UPDATE operation_step SET status = 'SUBMITTED' WHERE id = $1`,
      [step.step_id],
    );
  }
  if (step.operation_status === 'ORPHANED') {
    await client.query(
      `SELECT set_config('app.operation_actor', 'SYSTEM', true),
              set_config('app.operation_event_tx_hash', $1, true),
              set_config('app.operation_event_metadata', $2, true)`,
      [
        step.tx_hash,
        JSON.stringify({
          stepName: step.step_name,
          blockNumber: String(blockNumber),
        }),
      ],
    );
    await client.query(
      `UPDATE operation SET status = 'SUBMITTED' WHERE id = $1`,
      [step.operation_id],
    );
  }

  const reverted = await client.query(
    `UPDATE operation_step
        SET status = 'CHAIN_REVERTED'
      WHERE id = $1 AND tx_hash = $2 AND status = 'SUBMITTED'
      RETURNING id`,
    [step.step_id, step.tx_hash],
  );
  if (reverted.rowCount !== 1) return;

  await client.query(
    `SELECT set_config('app.operation_actor', 'SYSTEM', true),
            set_config('app.operation_event_tx_hash', $1, true),
            set_config('app.operation_event_metadata', $2, true)`,
    [
      step.tx_hash,
      JSON.stringify({
        stepName: step.step_name,
        blockNumber: String(blockNumber),
        ...(step.operation_kind === 'LISTING_DELETE'
          ? { reason: 'DELIST_REVERTED' }
          : {}),
      }),
    ],
  );
  await client.query(
    `UPDATE operation
        SET status = 'CHAIN_REVERTED',
            error_note = $2
      WHERE id = $1`,
    [step.operation_id, `${step.step_name} reverted on-chain`],
  );

  // For LISTING_CREATE, mark listing FAILED and release reservations.
  // For LISTING_DELETE (FEAT-09 T27), a revert means a buyer may have won the race;
  // do NOT touch listing status, listing_chain, or reservations.
  if (step.operation_kind === 'LISTING_CREATE') {
    await client.query(
      `UPDATE listing
          SET status = 'FAILED'
        WHERE id = $1 AND status = 'PENDING'`,
      [step.listing_id],
    );
    await client.query(
      `UPDATE reservation
          SET released_at = now()
        WHERE operation_id = $1 AND released_at IS NULL`,
      [step.operation_id],
    );
  }
}

async function finalizeConfirmedListingSteps(
  client: PoolClient,
  owner: string,
  deployment: ListingProjectorDeployment,
): Promise<void> {
  await indexerTransaction(client, owner, async () => {
    // 1. Finalize confirmed Step 1 (setApprovalForAll) once its block reaches finality depth.
    const { rows: approvals } = await client.query<{
      step_id: string;
      event_id: string;
    }>(
      `SELECT s.id AS step_id, e.id AS event_id
         FROM operation_step s
         JOIN operation o ON o.id = s.operation_id
         JOIN chain_event e
           ON e.operation_id = o.id
          AND e.tx_hash = s.tx_hash
          AND e.event_name = 'ApprovalForAll'
          AND e.decode_status = 'DECODED'
          AND e.applied_at IS NOT NULL
          AND e.orphaned_at IS NULL
         JOIN raw_block b
           ON b.block_number = e.block_number
          AND b.block_hash = e.block_hash
          AND b.orphaned_at IS NULL
         JOIN indexer_cursor c ON c.id = 'main'
        WHERE o.kind = 'LISTING_CREATE'
          AND o.status = 'SUBMITTED'
          AND s.step_index = 1
          AND s.name = 'setApprovalForAll'
          AND s.status = 'CONFIRMED'
          AND e.address = $1
          AND e.block_number <= c.last_block - f_finality_depth(now())
        ORDER BY e.block_number, e.log_index
        FOR UPDATE OF o, s, e`,
      [deployment.couponAddress],
    );

    for (const approval of approvals) {
      await client.query(
        `UPDATE chain_event
            SET finalized_at = coalesce(finalized_at, now())
          WHERE id = $1`,
        [approval.event_id],
      );
      await client.query(
        `UPDATE operation_step
            SET status = 'FINALIZED',
                finalized_at = coalesce(finalized_at, now())
          WHERE id = $1`,
        [approval.step_id],
      );
    }

    // 2. Finalize confirmed Step 2 (listCoupon): write listing_chain, activate listing, finalize operation.
    const { rows: listings } = await client.query<{
      operation_id: string;
      step_id: string;
      listing_id: string;
      event_id: string;
      tx_hash: string;
      block_number: string;
      chain_listing_id: string;
    }>(
      `SELECT o.id AS operation_id,
              s2.id AS step_id,
              l.id AS listing_id,
              e.id AS event_id,
              e.tx_hash,
              e.block_number::text,
              e.args->>'listingId' AS chain_listing_id
         FROM operation_step s2
         JOIN operation o ON o.id = s2.operation_id
         JOIN operation_step s1
           ON s1.operation_id = o.id
          AND s1.step_index = 1
          AND s1.name = 'setApprovalForAll'
          AND s1.status = 'FINALIZED'
         JOIN listing l ON l.id = o.subject_id
         JOIN chain_event e
           ON e.operation_id = o.id
          AND e.tx_hash = s2.tx_hash
          AND e.event_name = 'CouponListed'
          AND e.decode_status = 'DECODED'
          AND e.applied_at IS NOT NULL
          AND e.orphaned_at IS NULL
         JOIN raw_block b
           ON b.block_number = e.block_number
          AND b.block_hash = e.block_hash
          AND b.orphaned_at IS NULL
         JOIN indexer_cursor c ON c.id = 'main'
        WHERE o.kind = 'LISTING_CREATE'
          AND o.status = 'CONFIRMED'
          AND s2.step_index = 2
          AND s2.name = 'listCoupon'
          AND s2.status = 'CONFIRMED'
          AND l.status = 'PENDING'
          AND e.address = $1
          AND e.block_number <= c.last_block - f_finality_depth(now())
        ORDER BY e.block_number, e.log_index
        FOR UPDATE OF o, s2, l, e`,
      [deployment.marketplaceAddress],
    );

    for (const item of listings) {
      const chainListingId = uintString.parse(item.chain_listing_id);
      await client.query(
        `INSERT INTO listing_chain
           (listing_id, contract_address, chain_listing_id, created_block, created_tx_hash)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT DO NOTHING`,
        [
          item.listing_id,
          deployment.marketplaceAddress,
          chainListingId,
          item.block_number,
          item.tx_hash,
        ],
      );

      const verified = await client.query(
        `SELECT 1 FROM listing_chain
          WHERE listing_id = $1
            AND contract_address = $2
            AND chain_listing_id = $3
            AND created_block = $4
            AND created_tx_hash = $5`,
        [
          item.listing_id,
          deployment.marketplaceAddress,
          chainListingId,
          item.block_number,
          item.tx_hash,
        ],
      );
      if (verified.rowCount !== 1) {
        throw new ProjectorRejected('projector_listing_chain_conflict');
      }

      await client.query(
        `UPDATE listing SET status = 'ACTIVE' WHERE id = $1 AND status = 'PENDING'`,
        [item.listing_id],
      );
      await client.query(
        `UPDATE chain_event
            SET finalized_at = coalesce(finalized_at, now())
          WHERE id = $1`,
        [item.event_id],
      );
      await client.query(
        `UPDATE operation_step
            SET status = 'FINALIZED',
                finalized_at = coalesce(finalized_at, now())
          WHERE id = $1`,
        [item.step_id],
      );
      await client.query(
        `SELECT set_config('app.operation_actor', 'SYSTEM', true),
                set_config('app.operation_event_tx_hash', $1, true),
                set_config('app.operation_event_metadata', $2, true)`,
        [
          item.tx_hash,
          JSON.stringify({
            chainEventId: item.event_id,
            blockNumber: item.block_number,
            chainListingId,
          }),
        ],
      );
      await client.query(
        `UPDATE operation
            SET status = 'FINALIZED',
                finalized_at = coalesce(finalized_at, now())
          WHERE id = $1`,
        [item.operation_id],
      );
    }

    // 3. Finalize confirmed LISTING_DELETE (delistCoupon): close listing_chain, mark DELISTED, release reservations.
    const { rows: delists } = await client.query<{
      operation_id: string;
      step_id: string;
      listing_id: string;
      event_id: string;
      tx_hash: string;
      block_number: string;
      chain_listing_id: string;
      event_listing_id: string;
    }>(
      `SELECT o.id AS operation_id,
              s.id AS step_id,
              l.id AS listing_id,
              e.id AS event_id,
              e.tx_hash,
              e.block_number::text,
              lc.chain_listing_id,
              e.args->>'listingId' AS event_listing_id
         FROM operation_step s
         JOIN operation o ON o.id = s.operation_id
         JOIN listing l ON l.id = o.subject_id
         JOIN listing_chain lc ON lc.listing_id = l.id
         JOIN chain_event e
           ON e.operation_id = o.id
          AND e.tx_hash = s.tx_hash
          AND e.event_name = 'CouponDelisted'
          AND e.decode_status = 'DECODED'
          AND e.applied_at IS NOT NULL
          AND e.orphaned_at IS NULL
         JOIN raw_block b
           ON b.block_number = e.block_number
          AND b.block_hash = e.block_hash
          AND b.orphaned_at IS NULL
         JOIN indexer_cursor c ON c.id = 'main'
        WHERE o.kind = 'LISTING_DELETE'
          AND o.status = 'CONFIRMED'
          AND s.step_index = 1
          AND s.name = 'delistCoupon'
          AND s.status = 'CONFIRMED'
          AND l.status = 'ACTIVE'
          AND lc.contract_address = $1
          AND lc.close_reason IS NULL
          AND e.address = $1
          AND e.block_number <= c.last_block - f_finality_depth(now())
        ORDER BY e.block_number, e.log_index
        FOR UPDATE OF o, s, l, lc, e`,
      [deployment.marketplaceAddress],
    );

    for (const delist of delists) {
      if (delist.event_listing_id !== delist.chain_listing_id) {
        throw new ProjectorRejected('projector_listing_delete_id_mismatch');
      }

      await client.query(
        `UPDATE listing_chain
            SET closed_block = $2,
                closed_tx_hash = $3,
                close_reason = 'CANCELLED'
          WHERE listing_id = $1 AND close_reason IS NULL`,
        [delist.listing_id, delist.block_number, delist.tx_hash],
      );

      // Must transition listing to DELISTED BEFORE releasing COUPON_UNIT reservations (trg_coupon_hold_until_closed).
      await client.query(
        `UPDATE listing SET status = 'DELISTED' WHERE id = $1 AND status = 'ACTIVE'`,
        [delist.listing_id],
      );

      await client.query(
        `UPDATE reservation r
            SET released_at = now()
           FROM operation oc
          WHERE r.operation_id = oc.id
            AND oc.kind = 'LISTING_CREATE'
            AND oc.subject_id = $1
            AND oc.status = 'FINALIZED'
            AND r.released_at IS NULL`,
        [delist.listing_id],
      );

      await client.query(
        `UPDATE chain_event
            SET finalized_at = coalesce(finalized_at, now())
          WHERE id = $1`,
        [delist.event_id],
      );
      await client.query(
        `UPDATE operation_step
            SET status = 'FINALIZED',
                finalized_at = coalesce(finalized_at, now())
          WHERE id = $1`,
        [delist.step_id],
      );
      await client.query(
        `SELECT set_config('app.operation_actor', 'SYSTEM', true),
                set_config('app.operation_event_tx_hash', $1, true),
                set_config('app.operation_event_metadata', $2, true)`,
        [
          delist.tx_hash,
          JSON.stringify({
            chainEventId: delist.event_id,
            blockNumber: delist.block_number,
            chainListingId: delist.chain_listing_id,
          }),
        ],
      );
      await client.query(
        `UPDATE operation
            SET status = 'FINALIZED',
                finalized_at = coalesce(finalized_at, now())
          WHERE id = $1`,
        [delist.operation_id],
      );
    }

    await assertIndexerLease(client, owner);
  });
}

export async function projectListingOperations(
  client: PoolClient,
  owner: string,
  chain: ChainReader,
  settings: IndexerSettings,
  deployment: ListingProjectorDeployment,
  signal: AbortSignal,
  afterStepId: string,
): Promise<string> {
  const { rows } = await client.query(
    `SELECT s.id AS step_id,
            s.step_index,
            s.name AS step_name,
            s.status AS step_status,
            lower(s.tx_hash) AS tx_hash,
            lower(s.signer_address) AS signer_address,
            s.raw_tx,
            o.id AS operation_id,
            o.kind AS operation_kind,
            o.status AS operation_status,
            l.id AS listing_id,
            l.status AS listing_status,
            l.unit_price,
            l.quantity,
            lower(w.address) AS wallet_address,
            ctc.chain_type_id,
            coalesce(o.payload->>'paymentKind', 'THB') AS payment_kind,
            lower(ptc.contract_address) AS point_token_address,
            lc.chain_listing_id,
            s1.status AS step1_status
       FROM operation_step s
       JOIN operation o ON o.id = s.operation_id
       JOIN listing l ON l.id = o.subject_id
       JOIN wallet w ON w.owner_kind = l.seller_kind AND w.owner_id = l.seller_id
       JOIN coupon_type ct ON ct.id = l.coupon_type_id
       JOIN coupon_type_chain ctc ON ctc.coupon_type_id = ct.id
       LEFT JOIN listing_chain lc ON lc.listing_id = l.id
       LEFT JOIN point_type pt ON pt.id = o.payload->>'pointTypeId'
       LEFT JOIN point_type_chain ptc ON ptc.point_type_id = pt.id
       LEFT JOIN operation_step s1
         ON s1.operation_id = o.id AND s1.step_index = 1 AND s1.name = 'setApprovalForAll'
      WHERE o.kind IN ('LISTING_CREATE', 'LISTING_DELETE')
        AND o.status IN ('SUBMITTED', 'ORPHANED')
        AND s.status IN ('SUBMITTED', 'ORPHANED')
        AND s.tx_hash IS NOT NULL
        AND s.raw_tx IS NOT NULL
        AND s.id > $1
      ORDER BY s.id
      LIMIT 10`,
    [afterStepId],
  );

  const steps = rows.map((row) => pendingReceiptStepSchema.parse(row));
  const receipts = await Promise.all(
    steps.map((step) => chain.receipt(step.tx_hash, signal)),
  );

  for (const [index, receipt] of receipts.entries()) {
    const step = steps[index];
    if (!receipt) continue;

    const expectedTo =
      step.step_name === 'setApprovalForAll'
        ? deployment.couponAddress
        : deployment.marketplaceAddress;
    if (
      receipt.to !== expectedTo ||
      receipt.from !== step.signer_address.toLowerCase()
    ) {
      continue;
    }

    let onChainThbAddress: string | undefined;
    if (receipt.status === 1 && step.step_name === 'listCoupon') {
      const links = await readMarketplaceLinksAtBlock(
        chain,
        deployment,
        receipt.blockHash,
        signal,
      );
      onChainThbAddress = links.thbAddress;
    }

    await indexerTransaction(client, owner, async () => {
      const block = await client.query<{ timestamp: Date; finalized: boolean }>(
        `SELECT b.timestamp,
                b.block_number <= c.last_block - f_finality_depth(now()) AS finalized
           FROM raw_block b, indexer_cursor c
          WHERE b.block_number = $1
            AND b.block_hash = $2
            AND b.orphaned_at IS NULL
            AND c.id = 'main'`,
        [receipt.blockNumber, receipt.blockHash],
      );
      if (!block.rowCount) return;

      // Lock operation, step, and listing inside the transaction before mutating state.
      const locked = await client.query<{
        step_status: string;
        operation_status: string;
        listing_status: string;
      }>(
        `SELECT s.status AS step_status,
                o.status AS operation_status,
                l.status AS listing_status
           FROM operation_step s
           JOIN operation o ON o.id = s.operation_id
           JOIN listing l ON l.id = o.subject_id
          WHERE s.id = $1 AND o.id = $2
          FOR UPDATE OF o, s, l`,
        [step.step_id, step.operation_id],
      );
      if (
        locked.rowCount !== 1 ||
        !['SUBMITTED', 'ORPHANED'].includes(locked.rows[0].step_status) ||
        !['SUBMITTED', 'ORPHANED'].includes(locked.rows[0].operation_status)
      ) {
        return;
      }

      const currentStep: PendingReceiptStep = {
        ...step,
        step_status: locked.rows[0].step_status as 'SUBMITTED' | 'ORPHANED',
        operation_status: locked.rows[0].operation_status as
          | 'SUBMITTED'
          | 'ORPHANED',
        listing_status: locked.rows[0].listing_status,
      };

      if (receipt.status === 0) {
        if (!block.rows[0].finalized) return;
        await revertListingOperationAtFinality(
          client,
          currentStep,
          receipt.blockNumber,
        );
        await assertIndexerLease(client, owner);
        return;
      }

      if (currentStep.step_name === 'setApprovalForAll') {
        const log = verifyApprovalReceiptAndTx(
          currentStep,
          receipt.logs,
          deployment,
          settings.CHAIN_ID,
        );
        const eventId = await storeAndLinkEvent(
          client,
          log,
          block.rows[0].timestamp,
          'Coupon',
          'ApprovalForAll',
          currentStep.operation_id,
        );

        if (currentStep.operation_status === 'ORPHANED') {
          await client.query(
            `SELECT set_config('app.operation_actor', 'SYSTEM', true),
                    set_config('app.operation_event_tx_hash', $1, true),
                    set_config('app.operation_event_metadata', $2, true)`,
            [
              currentStep.tx_hash,
              JSON.stringify({
                chainEventId: eventId,
                blockNumber: String(receipt.blockNumber),
              }),
            ],
          );
          await client.query(
            `UPDATE operation SET status = 'SUBMITTED' WHERE id = $1`,
            [currentStep.operation_id],
          );
        }

        await client.query(
          `UPDATE operation_step
              SET status = 'CONFIRMED',
                  confirmed_at = coalesce(confirmed_at, $2)
            WHERE id = $1`,
          [currentStep.step_id, block.rows[0].timestamp],
        );
        await assertIndexerLease(client, owner);
        return;
      }

      if (currentStep.step_name === 'listCoupon') {
        const expectedPaymentToken =
          currentStep.payment_kind === 'THB'
            ? onChainThbAddress ?? ''
            : currentStep.point_token_address ?? '';
        if (
          !expectedPaymentToken ||
          (currentStep.payment_kind === 'POINT' &&
            expectedPaymentToken === onChainThbAddress)
        ) {
          throw new ProjectorRejected(
            'projector_listing_create_invalid_payment_token',
          );
        }

        const { log, chainListingId } = verifyListCouponReceiptAndTx(
          currentStep,
          receipt.logs,
          deployment,
          expectedPaymentToken,
          settings.CHAIN_ID,
        );
        const eventId = await storeAndLinkEvent(
          client,
          log,
          block.rows[0].timestamp,
          deployment.marketplaceAbiName,
          'CouponListed',
          currentStep.operation_id,
        );

        if (currentStep.operation_status === 'ORPHANED') {
          await client.query(
            `SELECT set_config('app.operation_actor', 'SYSTEM', true),
                    set_config('app.operation_event_tx_hash', $1, true),
                    set_config('app.operation_event_metadata', $2, true)`,
            [
              currentStep.tx_hash,
              JSON.stringify({
                chainEventId: eventId,
                blockNumber: String(receipt.blockNumber),
              }),
            ],
          );
          await client.query(
            `UPDATE operation SET status = 'SUBMITTED' WHERE id = $1`,
            [currentStep.operation_id],
          );
        }

        await client.query(
          `UPDATE operation_step
              SET status = 'CONFIRMED',
                  confirmed_at = coalesce(confirmed_at, $2)
            WHERE id = $1`,
          [currentStep.step_id, block.rows[0].timestamp],
        );
        await client.query(
          `SELECT set_config('app.operation_actor', 'SYSTEM', true),
                  set_config('app.operation_event_tx_hash', $1, true),
                  set_config('app.operation_event_metadata', $2, true)`,
          [
            currentStep.tx_hash,
            JSON.stringify({
              chainEventId: eventId,
              blockNumber: String(receipt.blockNumber),
              chainListingId,
            }),
          ],
        );
        await client.query(
          `UPDATE operation SET status = 'CONFIRMED' WHERE id = $1 AND status = 'SUBMITTED'`,
          [currentStep.operation_id],
        );
        await assertIndexerLease(client, owner);
        return;
      }

      if (currentStep.step_name === 'delistCoupon') {
        const { log, chainListingId } = verifyDelistCouponReceiptAndTx(
          currentStep,
          receipt.logs,
          deployment,
          settings.CHAIN_ID,
        );
        const eventId = await storeAndLinkEvent(
          client,
          log,
          block.rows[0].timestamp,
          deployment.marketplaceAbiName,
          'CouponDelisted',
          currentStep.operation_id,
        );

        if (currentStep.operation_status === 'ORPHANED') {
          await client.query(
            `SELECT set_config('app.operation_actor', 'SYSTEM', true),
                    set_config('app.operation_event_tx_hash', $1, true),
                    set_config('app.operation_event_metadata', $2, true)`,
            [
              currentStep.tx_hash,
              JSON.stringify({
                chainEventId: eventId,
                blockNumber: String(receipt.blockNumber),
              }),
            ],
          );
          await client.query(
            `UPDATE operation SET status = 'SUBMITTED' WHERE id = $1`,
            [currentStep.operation_id],
          );
        }

        await client.query(
          `UPDATE operation_step
              SET status = 'CONFIRMED',
                  confirmed_at = coalesce(confirmed_at, $2)
            WHERE id = $1`,
          [currentStep.step_id, block.rows[0].timestamp],
        );
        await client.query(
          `SELECT set_config('app.operation_actor', 'SYSTEM', true),
                  set_config('app.operation_event_tx_hash', $1, true),
                  set_config('app.operation_event_metadata', $2, true)`,
          [
            currentStep.tx_hash,
            JSON.stringify({
              chainEventId: eventId,
              blockNumber: String(receipt.blockNumber),
              chainListingId,
            }),
          ],
        );
        await client.query(
          `UPDATE operation SET status = 'CONFIRMED' WHERE id = $1 AND status = 'SUBMITTED'`,
          [currentStep.operation_id],
        );
        await assertIndexerLease(client, owner);
        return;
      }
    });
  }

  await finalizeConfirmedListingSteps(client, owner, deployment);
  const lastStep = steps[steps.length - 1];
  return steps.length === 10 && lastStep ? lastStep.step_id : '';
}
