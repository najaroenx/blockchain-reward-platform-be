import { OperationHandler } from '../runtime/outbox';
import { LocalThbChain } from './local-thb-chain';

export const thbMintKind = 'THB_MINT';
export const thbMintStep = 'mint';

export function prepareThbMint(chain: LocalThbChain): OperationHandler {
  return async (db, job) => {
    if (job.topic !== 'thb.mint.v1')
      throw new Error('Unexpected THB mint topic.');

    const [target] = await db.query(
      `SELECT s.id AS step_id, d.id AS deposit_id, d.amount_base, d.holder_id, w.address,
              CASE d.holder_kind WHEN 'MERCHANT' THEN 'MERCHANT_THB' ELSE 'CUSTOMER_THB' END AS account
         FROM operation o
         JOIN operation_step s ON s.operation_id = o.id
         JOIN thb_deposit d ON d.id = o.subject_id
         JOIN psp_webhook h ON h.id = d.webhook_id AND h.provider = d.provider
         JOIN wallet w ON w.owner_kind = d.holder_kind AND w.owner_id = d.holder_id
        WHERE o.id = $1 AND o.kind = $2 AND o.status = 'PENDING' AND o.actor_scope LIKE 'system:%'
          AND s.name = $3 AND s.step_index = 1 AND s.status = 'PENDING' AND s.raw_tx IS NULL
          AND d.status = 'CONFIRMED' AND h.signature_ok AND h.event_type = 'charge.complete'
          AND w.status = 'LIVE' AND w.address ~ '^0x[0-9a-fA-F]{40}$'
          AND w.address <> '0x' || repeat('0', 40)
          AND NOT EXISTS (SELECT 1 FROM operation_step extra WHERE extra.operation_id = o.id AND extra.id <> s.id)
        FOR UPDATE OF o, s, d FOR SHARE OF w, h`,
      [job.operationId, thbMintKind, thbMintStep],
    );
    if (!target) throw new ThbDepositNotReady();

    const signers = await db.query(
      'SELECT address, next_nonce FROM signer WHERE lower(address) = lower($1) AND enabled FOR UPDATE',
      [chain.signerAddress],
    );
    if (signers.length !== 1)
      throw new Error(
        'The THB minter requires exactly one enabled signer row.',
      );
    const [signer] = signers;
    const nonce = Math.max(
      Number(signer.next_nonce),
      await chain.pendingNonce(),
    );
    if (!Number.isSafeInteger(nonce) || nonce >= Number.MAX_SAFE_INTEGER) {
      throw new Error('The THB minter nonce is out of range.');
    }

    // This reservation has the deposit primary key. A second operation cannot sign a new mint.
    await db.query(
      `INSERT INTO thb_mint (deposit_id, operation_id, amount_base, to_account, to_account_id)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        target.deposit_id,
        job.operationId,
        target.amount_base,
        target.account,
        `${target.account}:${target.holder_id}`,
      ],
    );
    const signed = await chain.signMint(
      String(target.address),
      BigInt(String(target.amount_base)),
      nonce,
    );
    await db.query(
      'UPDATE signer SET next_nonce = $2, updated_at = clock_timestamp() WHERE address = $1',
      [signer.address, nonce + 1],
    );
    await db.query(
      `UPDATE operation_step SET signer_address = $2, nonce = $3, raw_tx = $4, tx_hash = $5
       WHERE id = $1`,
      [
        target.step_id,
        signer.address,
        nonce,
        Buffer.from(signed.raw),
        signed.hash,
      ],
    );
  };
}

class ThbDepositNotReady extends Error {}
