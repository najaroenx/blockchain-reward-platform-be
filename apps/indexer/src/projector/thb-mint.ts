import { hexlify, Transaction, ZeroAddress } from 'ethers';
import { PoolClient } from 'pg';
import { contractInterfaces } from '../decode/decode';
import { assertIndexerLease, indexerTransaction } from '../reader/lease';
import { IndexerSettings } from '../reader/settings';
import { ProjectorRejected } from './registry';

const abi = contractInterfaces.THB;
const mintTopic = abi.getEvent('Mint').topicHash;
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
  args: { minter: string; to: string; amount: string };
  raw_tx: Buffer;
  signer_address: string;
  status: 'SUBMITTED' | 'ORPHANED';
  amount_base: string;
  to_account: string;
  to_account_id: string;
  transfer_matches: boolean;
}

export function projectThbMints(
  client: PoolClient,
  owner: string,
  settings: IndexerSettings,
) {
  return indexerTransaction(client, owner, async () => {
    const { rows } = await client.query<MintEvent>(
      `SELECT e.id, o.id AS operation_id, s.id AS step_id, m.deposit_id, e.block_number,
              e.tx_hash, e.args, s.raw_tx, s.signer_address, o.status,
              m.amount_base, m.to_account, m.to_account_id,
              EXISTS (
                SELECT 1 FROM chain_event t
                 WHERE t.tx_hash = e.tx_hash AND t.block_hash = e.block_hash AND t.address = e.address
                   AND t.topic0 = $3 AND t.event_name = 'Transfer'
                   AND t.decode_status = 'DECODED' AND t.orphaned_at IS NULL
                   AND t.args->>'from' = $4 AND t.args->>'to' = e.args->>'to'
                   AND t.args->>'value' = e.args->>'amount'
              ) AS transfer_matches
         FROM chain_event e
         JOIN operation_step s ON s.tx_hash = e.tx_hash AND s.name = 'mint'
         JOIN operation o ON o.id = s.operation_id AND o.kind = 'THB_MINT'
         JOIN thb_mint m ON m.operation_id = o.id AND m.deposit_id = o.subject_id
         JOIN thb_deposit d ON d.id = m.deposit_id
         JOIN indexer_cursor c ON c.id = 'main' AND c.contract_address = e.address
        WHERE e.address = $1 AND e.topic0 = $2 AND e.event_name = 'Mint'
          AND e.decode_status = 'DECODED' AND e.orphaned_at IS NULL AND e.applied_at IS NULL
          AND e.block_number <= c.last_block - f_finality_depth(now())
          AND o.status IN ('SUBMITTED', 'ORPHANED') AND s.status = o.status
          AND m.applied_at IS NULL AND d.status = 'CONFIRMED'
        ORDER BY e.block_number, e.log_index
        LIMIT 100 FOR UPDATE OF e, o, s, m, d`,
      [
        settings.INDEXER_CONTRACT_ADDRESS,
        mintTopic,
        transferTopic,
        ZeroAddress,
      ],
    );
    for (const event of rows) {
      verifyMint(event, settings);
      await finalizeMint(client, event);
    }
    if (rows.length) await assertIndexerLease(client, owner);
    return rows.length;
  });
}

function verifyMint(event: MintEvent, settings: IndexerSettings) {
  const tx = Transaction.from(hexlify(event.raw_tx));
  const call = abi.parseTransaction({ data: tx.data, value: tx.value });
  const minter = tx.from?.toLowerCase();
  const to = call?.args.to?.toLowerCase();
  if (
    tx.hash !== event.tx_hash ||
    tx.chainId !== BigInt(settings.CHAIN_ID) ||
    tx.to?.toLowerCase() !== settings.INDEXER_CONTRACT_ADDRESS ||
    tx.value !== 0n ||
    minter !== event.signer_address.toLowerCase() ||
    minter !== event.args.minter ||
    call?.name !== 'mint' ||
    to !== event.args.to ||
    to === ZeroAddress ||
    call.args.amount.toString() !== event.amount_base ||
    event.args.amount !== event.amount_base ||
    !event.transfer_matches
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
