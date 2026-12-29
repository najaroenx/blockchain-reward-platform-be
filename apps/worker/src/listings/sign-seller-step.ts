import { z } from 'zod';
import { WorkerTransaction } from '../runtime/outbox';

const signerRowSchema = z.object({
  address: z.string(),
  key_ref: z.string(),
  next_nonce: z.string(),
  enabled: z.boolean(),
});

export class SellerSignerUnavailable extends Error {
  constructor(message = 'Seller wallet signer is unavailable or disabled.') {
    super(message);
  }
}

export async function signSellerStep(
  connection: WorkerTransaction,
  input: {
    stepId: string;
    sellerWalletAddress: string;
    walletKeyRef: string;
  },
  chain: { pendingNonce(signerAddress: string): Promise<number> },
  sign: (
    nonce: number,
    keyRef: string,
  ) => Promise<{ raw: Uint8Array; hash: string }>,
): Promise<{ signerAddress: string; nonce: number; txHash: string }> {
  const normalizedAddress = input.sellerWalletAddress.toLowerCase();
  if (!input.walletKeyRef.trim()) {
    throw new SellerSignerUnavailable('Seller wallet key reference is empty.');
  }

  // Register custodial wallet in signer table if absent, without re-enabling disabled signers.
  await connection.query(
    `INSERT INTO signer (address, key_ref, next_nonce, enabled)
     SELECT $1::varchar, $2, 0, true
      WHERE NOT EXISTS (SELECT 1 FROM signer WHERE lower(address) = $1::varchar)
     ON CONFLICT (address) DO NOTHING`,
    [normalizedAddress, input.walletKeyRef],
  );

  const signers = await connection.query(
    `SELECT address, key_ref, next_nonce::text, enabled
       FROM signer
      WHERE lower(address) = lower($1)
      FOR UPDATE`,
    [normalizedAddress],
  );
  if (signers.length !== 1) {
    throw new SellerSignerUnavailable();
  }
  const signer = signerRowSchema.parse(signers[0]);
  if (!signer.enabled) {
    throw new SellerSignerUnavailable('Seller wallet signer is disabled.');
  }

  const nonce = Math.max(
    Number(signer.next_nonce),
    await chain.pendingNonce(signer.address),
  );
  if (!Number.isSafeInteger(nonce) || nonce >= Number.MAX_SAFE_INTEGER) {
    throw new Error('Seller signer nonce is out of range.');
  }

  const signed = await sign(nonce, signer.key_ref);
  const normalizedHash = signed.hash.toLowerCase();

  await connection.query(
    `UPDATE signer
        SET next_nonce = $2, updated_at = clock_timestamp()
      WHERE address = $1`,
    [signer.address, nonce + 1],
  );

  const updated = await connection.query(
    `UPDATE operation_step
        SET signer_address = $2,
            nonce = $3,
            raw_tx = $4,
            tx_hash = $5
      WHERE id = $1 AND status = 'PENDING' AND raw_tx IS NULL AND tx_hash IS NULL
      RETURNING id`,
    [
      input.stepId,
      signer.address,
      nonce,
      Buffer.from(signed.raw),
      normalizedHash,
    ],
  );
  if (updated.length !== 1) {
    throw new Error(`Operation step ${input.stepId} is already signed.`);
  }

  return {
    signerAddress: signer.address,
    nonce,
    txHash: normalizedHash,
  };
}
