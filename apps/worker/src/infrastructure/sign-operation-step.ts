import { z } from 'zod';
import { WorkerTransaction } from '../runtime/outbox';

const signerRowSchema = z.object({
  address: z.string(),
  key_ref: z.string(),
  next_nonce: z.string(),
});

export async function signOperationStep(
  connection: WorkerTransaction,
  stepId: string,
  chain: { ownerAddress: string; pendingNonce(): Promise<number> },
  sign: (
    nonce: number,
    keyRef: string,
  ) => Promise<{ raw: Uint8Array; hash: string }>,
) {
  const signers = await connection.query(
    `SELECT address, key_ref, next_nonce::text FROM signer
       WHERE lower(address) = lower($1) AND enabled FOR UPDATE`,
    [chain.ownerAddress],
  );
  if (signers.length !== 1) throw new OwnerSignerUnavailable();
  const signer = signerRowSchema.parse(signers[0]);
  const nonce = Math.max(Number(signer.next_nonce), await chain.pendingNonce());
  if (!Number.isSafeInteger(nonce) || nonce >= Number.MAX_SAFE_INTEGER) {
    throw new Error('Owner signer nonce is out of range.');
  }
  const signed = await sign(nonce, signer.key_ref);
  await connection.query(
    `UPDATE signer SET next_nonce = $2, updated_at = clock_timestamp()
       WHERE address = $1`,
    [signer.address, nonce + 1],
  );
  // Worker commits this write with the outbox acknowledgement. Broadcast reads it after commit.
  await connection.query(
    `UPDATE operation_step SET signer_address = $2, nonce = $3, raw_tx = $4, tx_hash = $5
       WHERE id = $1`,
    [stepId, signer.address, nonce, Buffer.from(signed.raw), signed.hash],
  );
}

class OwnerSignerUnavailable extends Error {}
