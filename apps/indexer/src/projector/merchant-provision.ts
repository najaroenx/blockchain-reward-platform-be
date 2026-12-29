import { hexlify, Transaction } from 'ethers';
import { DatabaseError, PoolClient } from 'pg';
import { contractInterfaces, decodeLog } from '../decode/decode';
import { ChainChanged, ChainLog, ChainReader } from '../reader/chain-reader';
import { assertIndexerLease, indexerTransaction } from '../reader/lease';
import {
  ListingProjectorDeployment,
  requireEventTopic,
  storeAndLinkEvent,
} from './listing-operations';
import { ProjectorRejected } from './registry';

const receiptBatchSize = 50;
const receiptConcurrency = 10;

export type MerchantProvisionStepName =
  | 'whitelistMerchant'
  | 'setApprovalForAll';

export interface MerchantProvisionStep {
  readonly step_id: string;
  readonly step_name: MerchantProvisionStepName;
  readonly step_status: string;
  readonly tx_hash: string;
  readonly signer_address: string;
  readonly raw_tx: Buffer;
  readonly operation_id: string;
  readonly operation_status: string;
  readonly wallet_address: string;
}

export interface MerchantProvisionRejection {
  readonly operationId: string;
  readonly reason: string;
}

type Receipt = NonNullable<Awaited<ReturnType<ChainReader['receipt']>>>;

function describeStep(
  step: MerchantProvisionStep,
  deployment: ListingProjectorDeployment,
) {
  if (step.step_name === 'whitelistMerchant') {
    return {
      abiName: deployment.marketplaceAbiName,
      contract: deployment.marketplaceAddress,
      method: 'addToWhitelist',
      callArgs: [step.wallet_address],
      event: 'AddressWhitelisted',
      eventArgs: { account: step.wallet_address },
    };
  }
  return {
    abiName: 'Coupon' as const,
    contract: deployment.couponAddress,
    method: 'setApprovalForAll',
    callArgs: [deployment.marketplaceAddress, true],
    event: 'ApprovalForAll',
    eventArgs: {
      account: step.wallet_address,
      operator: deployment.marketplaceAddress,
      approved: true,
    },
  };
}

const normalize = (value: unknown) =>
  typeof value === 'string' ? value.toLowerCase() : value;

/** Checks that the signed bytes are exactly the call this step is allowed to make. */
export function verifyMerchantProvisionTx(
  step: MerchantProvisionStep,
  deployment: ListingProjectorDeployment,
  chainId: number,
): void {
  const expected = describeStep(step, deployment);
  let matches = false;
  try {
    const tx = Transaction.from(hexlify(step.raw_tx));
    const call = contractInterfaces[expected.abiName].parseTransaction(tx);
    matches =
      tx.hash === step.tx_hash &&
      tx.chainId === BigInt(chainId) &&
      tx.to?.toLowerCase() === expected.contract &&
      tx.value === 0n &&
      tx.from?.toLowerCase() === step.signer_address &&
      (step.step_name === 'whitelistMerchant' ||
        step.signer_address === step.wallet_address) &&
      call?.name === expected.method &&
      expected.callArgs.every(
        (value, index) => normalize(call.args[index]) === value,
      );
  } catch {
    // Undecodable bytes are a mismatch.
  }
  if (!matches)
    throw new ProjectorRejected('projector_merchant_provision_tx_mismatch');
}

/** Returns the one log that proves the step took effect for this merchant's wallet. */
export function verifyMerchantProvisionLog(
  step: MerchantProvisionStep,
  logs: readonly ChainLog[],
  deployment: ListingProjectorDeployment,
): ChainLog {
  const expected = describeStep(step, deployment);
  const topic = requireEventTopic(
    contractInterfaces[expected.abiName],
    expected.event,
  );
  const matches = logs.filter(
    (log) => log.address === expected.contract && log.topics[0] === topic,
  );
  if (matches.length !== 1)
    throw new ProjectorRejected('projector_merchant_provision_missing_event');
  const [log] = matches;
  const { args } = decodeLog(expected.abiName, log.topics, log.data);
  if (
    !args ||
    Object.entries(expected.eventArgs).some(
      ([name, value]) => args[name] !== value,
    )
  )
    throw new ProjectorRejected('projector_merchant_provision_args_mismatch');
  return log;
}

async function assertCouponLink(
  chain: ChainReader,
  deployment: ListingProjectorDeployment,
  blockHash: string,
  signal: AbortSignal,
): Promise<void> {
  const abi = contractInterfaces[deployment.marketplaceAbiName];
  const encoded = await chain.callAt(
    deployment.marketplaceAddress,
    abi.encodeFunctionData('couponContract'),
    blockHash,
    signal,
  );
  const [linked] = abi.decodeFunctionResult('couponContract', encoded);
  if (String(linked).toLowerCase() !== deployment.couponAddress)
    throw new ChainChanged(
      'Marketplace does not link to the configured Coupon contract',
    );
}

async function setOperationStatus(
  client: PoolClient,
  operationId: string,
  status: 'SUBMITTED' | 'CONFIRMED' | 'CHAIN_REVERTED' | 'FINALIZED',
  txHash: string,
  metadata: Record<string, string>,
  errorNote: string | null = null,
): Promise<void> {
  // trg_operation_event_write runs after the update and copies these settings.
  await client.query(
    `WITH event AS MATERIALIZED (
       SELECT set_config('app.operation_actor', 'SYSTEM', true),
              set_config('app.operation_event_tx_hash', $4, true),
              set_config('app.operation_event_metadata', $5, true)
     )
     UPDATE operation
        SET status = $2::varchar,
            error_note = coalesce($3, error_note),
            finalized_at = CASE WHEN $2::varchar = 'FINALIZED'
                                THEN coalesce(finalized_at, now()) END
       FROM event
      WHERE id = $1`,
    [operationId, status, errorNote, txHash, JSON.stringify(metadata)],
  );
}

interface ProvisionEvidence {
  readonly step: MerchantProvisionStep;
  readonly receipt: Receipt;
  /** Absent when the transaction reverted. */
  readonly log?: ChainLog;
}

async function applyReceipt(
  client: PoolClient,
  { step: candidate, receipt, log }: ProvisionEvidence,
  deployment: ListingProjectorDeployment,
): Promise<void> {
  // The Worker may have moved these rows while the receipt was being fetched.
  const { rows } = await client.query<{
    step_status: string;
    operation_status: string;
    timestamp: Date;
    finalized: boolean;
  }>(
    `SELECT s.status AS step_status, o.status AS operation_status, b.timestamp,
              b.block_number <= c.last_block - f_finality_depth(now()) AS finalized
         FROM operation_step s
         JOIN operation o ON o.id = s.operation_id
         JOIN raw_block b ON b.block_number = $3 AND b.block_hash = $4
          AND b.orphaned_at IS NULL
         JOIN indexer_cursor c ON c.id = 'main'
        WHERE s.id = $1 AND s.tx_hash = $2
          AND s.status IN ('SUBMITTED', 'ORPHANED')
          AND o.status IN ('SUBMITTED', 'ORPHANED')
        FOR UPDATE OF o, s`,
    [
      candidate.step_id,
      candidate.tx_hash,
      receipt.blockNumber,
      receipt.blockHash,
    ],
  );
  if (!rows.length) return;
  const [{ timestamp, finalized, ...statuses }] = rows;
  const step = { ...candidate, ...statuses };

  const metadata = { blockNumber: String(receipt.blockNumber) };

  if (receipt.status === 0) {
    // CHAIN_REVERTED cannot be undone, so wait until the block cannot be either.
    if (!finalized) return;
    if (step.operation_status === 'ORPHANED')
      await setOperationStatus(
        client,
        step.operation_id,
        'SUBMITTED',
        step.tx_hash,
        metadata,
      );
    await client.query(
      "UPDATE operation_step SET status = 'CHAIN_REVERTED' WHERE id = $1",
      [step.step_id],
    );
    await setOperationStatus(
      client,
      step.operation_id,
      'CHAIN_REVERTED',
      step.tx_hash,
      { ...metadata, stepName: step.step_name },
      `${step.step_name} reverted on-chain`,
    );
    return;
  }

  const expected = describeStep(step, deployment);
  const chainEventId = await storeAndLinkEvent(
    client,
    log,
    timestamp,
    expected.abiName,
    expected.event,
    step.operation_id,
  );
  if (step.operation_status === 'ORPHANED')
    await setOperationStatus(
      client,
      step.operation_id,
      'SUBMITTED',
      step.tx_hash,
      { ...metadata, chainEventId },
    );
  await client.query(
    `UPDATE operation_step
          SET status = 'CONFIRMED', confirmed_at = coalesce(confirmed_at, now())
        WHERE id = $1`,
    [step.step_id],
  );
  if (step.step_name === 'setApprovalForAll')
    await setOperationStatus(
      client,
      step.operation_id,
      'CONFIRMED',
      step.tx_hash,
      { ...metadata, chainEventId },
    );
}

/** Joins a CONFIRMED step to its applied event once that event's block is at finality depth. */
const finalEvent = `
  JOIN chain_event e ON e.operation_id = o.id AND e.tx_hash = s.tx_hash
   AND e.applied_at IS NOT NULL AND e.orphaned_at IS NULL
  JOIN raw_block b ON b.block_number = e.block_number AND b.block_hash = e.block_hash
   AND b.orphaned_at IS NULL
  JOIN indexer_cursor c ON c.id = 'main'
   AND e.block_number <= c.last_block - f_finality_depth(now())`;

async function finalizeSteps(
  client: PoolClient,
  rows: readonly { step_id: string; event_id: string }[],
): Promise<void> {
  await client.query(
    `UPDATE chain_event SET finalized_at = coalesce(finalized_at, now())
      WHERE id = ANY ($1)`,
    [rows.map((row) => row.event_id)],
  );
  await client.query(
    `UPDATE operation_step
        SET status = 'FINALIZED', finalized_at = coalesce(finalized_at, now())
      WHERE id = ANY ($1)`,
    [rows.map((row) => row.step_id)],
  );
}

async function finalizeWhitelistSteps(
  client: PoolClient,
  owner: string,
  marketplaceAddress: string,
): Promise<void> {
  await indexerTransaction(client, owner, async () => {
    const { rows } = await client.query<{ step_id: string; event_id: string }>(
      `SELECT s.id AS step_id, e.id AS event_id
         FROM operation o JOIN operation_step s ON s.operation_id = o.id
         ${finalEvent}
        WHERE o.kind = 'MERCHANT_PROVISION' AND o.status = 'SUBMITTED'
          AND s.name = 'whitelistMerchant' AND s.status = 'CONFIRMED'
          AND e.event_name = 'AddressWhitelisted' AND e.address = $1
        FOR UPDATE OF o, s, e`,
      [marketplaceAddress],
    );
    if (!rows.length) return;
    await finalizeSteps(client, rows);
    await assertIndexerLease(client, owner);
  });
}

async function activateMerchants(
  client: PoolClient,
  owner: string,
  couponAddress: string,
): Promise<void> {
  await indexerTransaction(client, owner, async () => {
    const { rows } = await client.query<{
      operation_id: string;
      step_id: string;
      merchant_id: string;
      wallet_id: string;
      event_id: string;
      tx_hash: string;
      block_number: string;
    }>(
      `SELECT o.id AS operation_id, s.id AS step_id, m.id AS merchant_id,
              w.id AS wallet_id, e.id AS event_id, e.tx_hash, e.block_number::text
         FROM operation o JOIN operation_step s ON s.operation_id = o.id
         JOIN operation_step s1 ON s1.operation_id = o.id
          AND s1.name = 'whitelistMerchant' AND s1.status = 'FINALIZED'
         JOIN merchant m ON m.id = o.subject_id AND m.status = 'PENDING'
         JOIN wallet w ON w.owner_kind = 'MERCHANT' AND w.owner_id = m.id
          AND w.status IN ('REQUESTED', 'LIVE')
         ${finalEvent}
        WHERE o.kind = 'MERCHANT_PROVISION' AND o.status = 'CONFIRMED'
          AND s.name = 'setApprovalForAll' AND s.status = 'CONFIRMED'
          AND e.event_name = 'ApprovalForAll' AND e.address = $1
        ORDER BY e.block_number, e.log_index
        FOR UPDATE OF o, s, m, w, e`,
      [couponAddress],
    );
    if (!rows.length) return;
    await finalizeSteps(client, rows);
    await client.query(
      `UPDATE wallet SET status = 'LIVE', live_at = coalesce(live_at, now())
        WHERE id = ANY ($1)`,
      [rows.map((row) => row.wallet_id)],
    );
    // trg_merchant_activation_guard needs both final steps and the LIVE wallet first.
    await client.query(
      `UPDATE merchant SET status = 'ACTIVE', activated_at = coalesce(activated_at, now())
        WHERE id = ANY ($1)`,
      [rows.map((row) => row.merchant_id)],
    );
    for (const row of rows)
      await setOperationStatus(
        client,
        row.operation_id,
        'FINALIZED',
        row.tx_hash,
        { chainEventId: row.event_id, blockNumber: row.block_number },
      );
    await assertIndexerLease(client, owner);
  });
}

/**
 * Moves MERCHANT_PROVISION operations forward from Marketplace and Coupon receipts, and activates
 * the merchant when the second step is final. A merchant whose evidence does not match keeps its
 * state and is returned in `rejected`, so it cannot hold up the others.
 */
export async function projectMerchantProvisions(
  client: PoolClient,
  owner: string,
  chain: ChainReader,
  chainId: number,
  deployment: ListingProjectorDeployment,
  signal: AbortSignal,
  afterStepId: string,
): Promise<{ lastStepId: string; rejected: MerchantProvisionRejection[] }> {
  const rejected: MerchantProvisionRejection[] = [];
  const reject = (operationId: string, error: unknown) => {
    if (error instanceof ProjectorRejected)
      rejected.push({ operationId, reason: error.reason });
    else if (error instanceof DatabaseError && error.constraint)
      rejected.push({ operationId, reason: error.constraint });
    else throw error;
  };
  const apply = (evidence: readonly ProvisionEvidence[]) =>
    indexerTransaction(client, owner, async () => {
      for (const item of evidence) await applyReceipt(client, item, deployment);
      await assertIndexerLease(client, owner);
    });

  const { rows: steps } = await client.query<
    MerchantProvisionStep & { tip_hash: string }
  >(
    `SELECT s.id AS step_id, s.name AS step_name, s.status AS step_status,
            s.tx_hash, lower(s.signer_address) AS signer_address, s.raw_tx,
            o.id AS operation_id, o.status AS operation_status,
            lower(w.address) AS wallet_address, c.last_block_hash AS tip_hash
       FROM operation o
       JOIN operation_step s ON s.operation_id = o.id
       JOIN wallet w ON w.owner_kind = 'MERCHANT' AND w.owner_id = o.subject_id
       JOIN indexer_cursor c ON c.id = 'main'
      WHERE o.kind = 'MERCHANT_PROVISION'
        AND o.status IN ('SUBMITTED', 'ORPHANED')
        AND s.status IN ('SUBMITTED', 'ORPHANED')
        AND s.tx_hash IS NOT NULL AND s.signer_address IS NOT NULL
        AND (s.name = 'whitelistMerchant'
          OR (s.name = 'setApprovalForAll' AND EXISTS (
            SELECT 1 FROM operation_step s1
             WHERE s1.operation_id = o.id AND s1.name = 'whitelistMerchant'
               AND s1.status = 'FINALIZED')))
      -- Starts after the last page and wraps, so stuck steps cannot starve the others.
      ORDER BY s.id > $1 DESC, s.id
      LIMIT ${receiptBatchSize}`,
    [afterStepId],
  );

  let linkChecked = false;
  for (let start = 0; start < steps.length; start += receiptConcurrency) {
    const group = steps.slice(start, start + receiptConcurrency);
    const receipts = await Promise.all(
      group.map((step) => chain.receipt(step.tx_hash, signal)),
    );
    const evidence: ProvisionEvidence[] = [];
    for (const [index, receipt] of receipts.entries()) {
      if (!receipt) continue;
      const step = group[index];
      try {
        verifyMerchantProvisionTx(step, deployment, chainId);
        const log = receipt.status
          ? verifyMerchantProvisionLog(step, receipt.logs, deployment)
          : undefined;
        evidence.push({ step, receipt, log });
      } catch (error: unknown) {
        reject(step.operation_id, error);
      }
    }
    if (!evidence.length) continue;
    if (!linkChecked) {
      await assertCouponLink(chain, deployment, group[0].tip_hash, signal);
      linkChecked = true;
    }
    try {
      await apply(evidence);
    } catch {
      // The group rolled back as a whole; one at a time shows which merchant is at fault.
      for (const item of evidence)
        await apply([item]).catch((error: unknown) =>
          reject(item.step.operation_id, error),
        );
    }
  }

  await finalizeWhitelistSteps(client, owner, deployment.marketplaceAddress);
  await activateMerchants(client, owner, deployment.couponAddress);

  return {
    lastStepId:
      steps.length === receiptBatchSize ? steps[steps.length - 1].step_id : '',
    rejected,
  };
}
