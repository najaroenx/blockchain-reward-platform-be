import { hexlify, Interface, Transaction, ZeroAddress } from 'ethers';
import { PoolClient } from 'pg';
import { sandboxThbAbi } from '@app/contracts';
import { ChainReader } from '../reader/chain-reader';
import { assertIndexerLease, indexerTransaction } from '../reader/lease';
import { storeChainLog } from '../reader/reader.store';
import { IndexerSettings } from '../reader/settings';
import { ProjectorRejected } from './registry';

const abi = new Interface(sandboxThbAbi);
const transferTopic = abi.getEvent('Transfer').topicHash;
// FEAT-10 uses this account as the offset for THB issuance.
const issuanceAccount = 'ISSUANCE:thb';

interface MintEvent {
  id: string;
  operation_id: string;
  step_id: string;
  deposit_id: string;
  block_number: string;
  tx_hash: string;
  args: { from: string; to: string; value: string };
  raw_tx: Buffer;
  signer_address: string;
  status: 'SUBMITTED' | 'ORPHANED';
  amount_base: string;
  to_account: string;
  to_account_id: string;
  recipient: string;
}

async function projectTransfer(
  client: PoolClient,
  settings: IndexerSettings,
  txHash: string,
) {
  const { rows } = await client.query<MintEvent>(
    `SELECT e.id, o.id AS operation_id, s.id AS step_id, m.deposit_id, e.block_number,
              e.tx_hash, e.args, s.raw_tx, s.signer_address, o.status,
              m.amount_base, m.to_account, m.to_account_id,
              lower(w.address) AS recipient
         FROM chain_event e
         JOIN operation_step s ON s.tx_hash = e.tx_hash AND s.name = 'mint'
         JOIN operation o ON o.id = s.operation_id AND o.kind = 'THB_MINT'
         JOIN thb_mint m ON m.operation_id = o.id AND m.deposit_id = o.subject_id
         JOIN thb_deposit d ON d.id = m.deposit_id
         JOIN wallet w ON w.owner_id=d.holder_id AND w.owner_kind='MERCHANT'
         JOIN deposit_verification v ON v.deposit_id=d.id AND v.rejection IS NULL
         JOIN raw_block b ON b.block_hash=e.block_hash AND b.block_number=e.block_number AND b.orphaned_at IS NULL
         JOIN indexer_cursor c ON c.id = 'main'
        WHERE e.tx_hash=$4 AND e.address = $1 AND e.topic0 = $2 AND e.event_name = 'Transfer'
          AND e.args->>'from'=$3 AND d.provider='manual' AND d.holder_kind='MERCHANT'
          AND m.amount_base=d.amount_base AND m.to_account='MERCHANT_THB'
          AND m.to_account_id='MERCHANT_THB:' || d.holder_id
          AND e.decode_status = 'DECODED' AND e.orphaned_at IS NULL AND e.applied_at IS NULL
          AND e.block_number <= c.last_block - f_finality_depth(now())
          AND o.status IN ('SUBMITTED', 'ORPHANED') AND s.status = o.status
          AND m.applied_at IS NULL AND d.status = 'CONFIRMED'
        ORDER BY e.block_number, e.log_index
        FOR UPDATE OF e, o, s, m, d`,
    [settings.THB_CONTRACT_ADDRESS, transferTopic, ZeroAddress, txHash],
  );
  if (rows.length !== 1)
    throw new ProjectorRejected('projector_thb_mint_missing_transfer');
  verifyMint(rows[0], settings);
  await finalizeMint(client, rows[0]);
}

function verifyMint(event: MintEvent, settings: IndexerSettings) {
  const tx = Transaction.from(hexlify(event.raw_tx));
  const call = abi.parseTransaction({ data: tx.data, value: tx.value });
  const minter = tx.from?.toLowerCase();
  const to = call?.args[0]?.toLowerCase();
  if (
    tx.hash !== event.tx_hash ||
    tx.chainId !== BigInt(settings.CHAIN_ID) ||
    tx.to?.toLowerCase() !== settings.THB_CONTRACT_ADDRESS ||
    tx.value !== 0n ||
    minter !== event.signer_address.toLowerCase() ||
    event.args.from !== ZeroAddress ||
    call?.name !== 'mint' ||
    to !== event.args.to ||
    to === ZeroAddress ||
    call.args[1].toString() !== event.amount_base ||
    event.args.value !== event.amount_base ||
    to !== event.recipient
  ) {
    throw new ProjectorRejected('projector_thb_mint_evidence_mismatch');
  }
}

async function finalizeMint(client: PoolClient, mint: MintEvent) {
  await client.query(
    `UPDATE chain_event SET operation_id = $2, applied_at = now(), finalized_at = now()
      WHERE id = $1`,
    [mint.id, mint.operation_id],
  );
  await client.query(
    `UPDATE thb_mint SET chain_event_id = $2, tx_hash = $3, minted_block = $4, applied_at = now()
      WHERE deposit_id = $1`,
    [mint.deposit_id, mint.id, mint.tx_hash, mint.block_number],
  );
  await client.query(
    `INSERT INTO ledger_entry (id, operation_id, entry_seq, account, account_id, amount)
     VALUES ($1 || ':thb-credit', $1, 1, $2, $3, $4),
            ($1 || ':thb-issuance', $1, 2, 'ISSUANCE', $5, '-' || $4)`,
    [
      mint.operation_id,
      mint.to_account,
      mint.to_account_id,
      mint.amount_base,
      issuanceAccount,
    ],
  );
  await client.query(
    `INSERT INTO thb_balance (account, account_id, amount)
     VALUES ($1, $2, $3), ('ISSUANCE', $4, '-' || $3)
     ON CONFLICT (account, account_id) DO UPDATE
       SET amount = (thb_balance.amount::numeric + excluded.amount::numeric)::text,
           updated_at = now()`,
    [mint.to_account, mint.to_account_id, mint.amount_base, issuanceAccount],
  );
  await client.query("UPDATE thb_deposit SET status = 'MINTED' WHERE id = $1", [
    mint.deposit_id,
  ]);
  await client.query(
    `SELECT set_config('app.operation_actor', 'SYSTEM', true),
            set_config('app.operation_event_tx_hash', $1, true),
            set_config('app.operation_event_metadata', json_build_object('chainEventId', $2::text)::text, true)`,
    [mint.tx_hash, mint.id],
  );
  if (mint.status === 'ORPHANED') {
    await client.query(
      "UPDATE operation_step SET status = 'SUBMITTED' WHERE id = $1",
      [mint.step_id],
    );
    await client.query(
      "UPDATE operation SET status = 'SUBMITTED' WHERE id = $1",
      [mint.operation_id],
    );
  }
  await client.query(
    "UPDATE operation_step SET status = 'CONFIRMED', confirmed_at = now() WHERE id = $1",
    [mint.step_id],
  );
  await client.query(
    "UPDATE operation SET status = 'CONFIRMED' WHERE id = $1",
    [mint.operation_id],
  );
  await client.query(
    "UPDATE operation_step SET status = 'FINALIZED', finalized_at = now() WHERE id = $1",
    [mint.step_id],
  );
  await client.query(
    "UPDATE operation SET status = 'FINALIZED' WHERE id = $1",
    [mint.operation_id],
  );
}

// Receipts share the existing canonical block history, even when the primary cursor tracks Coupon.
// A revert has no Transfer, so scan outstanding hashes independently of decoded logs.
export async function projectThbReceipts(
  client: PoolClient,
  owner: string,
  chain: ChainReader,
  settings: IndexerSettings,
  signal: AbortSignal,
  after: string,
) {
  const { rows } = await client.query<{
    id: string;
    tx_hash: string;
    signer_address: string;
  }>(
    `
    SELECT s.id,s.tx_hash,s.signer_address FROM operation_step s
    JOIN operation o ON o.id=s.operation_id AND o.kind='THB_MINT' AND o.status IN ('SUBMITTED','ORPHANED')
    JOIN thb_mint m ON m.operation_id=o.id AND m.applied_at IS NULL
    JOIN deposit_verification v ON v.deposit_id=m.deposit_id AND v.rejection IS NULL
    WHERE s.status=o.status AND s.name='mint' AND s.id>$1 AND o.actor_scope='system:deposits'
    ORDER BY s.id LIMIT 10`,
    [after],
  );
  const receipts = await Promise.all(
    rows.map((step) => chain.receipt(step.tx_hash, signal)),
  );
  for (const [i, receipt] of receipts.entries()) {
    if (
      !receipt ||
      receipt.to !== settings.THB_CONTRACT_ADDRESS ||
      receipt.from !== rows[i].signer_address.toLowerCase()
    )
      continue;
    await indexerTransaction(client, owner, async () => {
      const block = await client.query<{ timestamp: Date; finalized: boolean }>(
        `
        SELECT b.timestamp,b.block_number<=c.last_block-f_finality_depth(now()) AS finalized FROM raw_block b,indexer_cursor c
        WHERE b.block_number=$1 AND b.block_hash=$2 AND b.orphaned_at IS NULL
        AND c.id='main'`,
        [receipt.blockNumber, receipt.blockHash],
      );
      if (!block.rowCount) return;
      if (receipt.status === 1) {
        const [log] = receipt.logs;
        if (
          receipt.logs.length !== 1 ||
          log.address !== receipt.to ||
          log.blockHash !== receipt.blockHash ||
          log.blockNumber !== receipt.blockNumber ||
          log.transactionHash !== receipt.transactionHash ||
          log.topics[0] !== transferTopic
        )
          throw new ProjectorRejected('projector_thb_mint_receipt_mismatch');
        await storeChainLog(client, log, block.rows[0].timestamp, 'THB');
        if (block.rows[0].finalized)
          await projectTransfer(client, settings, receipt.transactionHash);
        await assertIndexerLease(client, owner);
        return;
      }
      if (!block.rows[0].finalized) return;
      const result = await client.query<{ operation_id: string }>(
        `
        UPDATE operation_step s SET status='CHAIN_REVERTED'
        WHERE s.id=$1 AND s.tx_hash=$2 AND s.status='SUBMITTED'
        RETURNING s.operation_id`,
        [rows[i].id, receipt.transactionHash],
      );
      if (!result.rowCount) return;
      await client.query(
        `SELECT set_config('app.operation_event_tx_hash',$1,true),
        set_config('app.operation_event_metadata',$2,true)`,
        [receipt.transactionHash, JSON.stringify(receipt)],
      );
      await client.query(
        "UPDATE operation SET status='CHAIN_REVERTED',error_note='THB mint reverted' WHERE id=$1",
        [result.rows[0].operation_id],
      );
      await assertIndexerLease(client, owner);
    });
  }
  return rows.length === 10 ? rows.at(-1).id : '';
}
