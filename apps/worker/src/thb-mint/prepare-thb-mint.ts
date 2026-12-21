import { signOperationStep } from '../infrastructure/sign-operation-step';
import { Interface, hexlify, Transaction } from 'ethers';
import { sandboxThbAbi } from '@app/contracts';
import { PoolClient } from 'pg';
import { OperationHandler } from '../runtime/outbox';
import { EvmOwnerChain } from '../infrastructure/evm-owner-chain';

export const thbMintKind = 'THB_MINT';
export const thbMintStep = 'mint';

const targetQuery = `SELECT s.id AS step_id, d.id AS deposit_id, d.amount_base, w.address
         FROM operation o
         JOIN operation_step s ON s.operation_id = o.id
         JOIN thb_deposit d ON d.id = o.subject_id
         JOIN deposit_verification v ON v.deposit_id=d.id AND v.rejection IS NULL
         JOIN thb_mint m ON m.deposit_id=d.id AND m.operation_id=o.id AND m.applied_at IS NULL
           AND m.amount_base=d.amount_base AND m.to_account='MERCHANT_THB'
           AND m.to_account_id='MERCHANT_THB:' || d.holder_id
         JOIN wallet w ON w.owner_kind = d.holder_kind AND w.owner_id = d.holder_id
        WHERE o.id = $1 AND o.kind = $2 AND o.status IN ('PENDING','ORPHANED') AND o.actor_scope='system:deposits' AND o.payload->>'depositId'=d.id
          AND s.name = $3 AND s.step_index = 1 AND s.status=o.status AND (s.raw_tx IS NOT NULL)=$4
          AND d.status = 'CONFIRMED' AND d.provider='manual' AND d.holder_kind='MERCHANT'
          AND w.status = 'LIVE' AND w.address ~ '^0x[0-9a-fA-F]{40}$'
          AND w.address <> '0x' || repeat('0', 40)
          AND NOT EXISTS (SELECT 1 FROM operation_step extra WHERE extra.operation_id = o.id AND extra.id <> s.id)
        FOR UPDATE OF o, s, d, m FOR SHARE OF w, v`;
const abi = new Interface(sandboxThbAbi);

export async function verifySignedMint(
  client: PoolClient,
  operationId: string,
  raw: Buffer,
) {
  const { rows } = await client.query(targetQuery, [
    operationId,
    thbMintKind,
    thbMintStep,
    true,
  ]);
  if (
    rows.length !== 1 ||
    Transaction.from(hexlify(raw)).data !==
      abi.encodeFunctionData('mint', [rows[0].address, rows[0].amount_base])
  )
    throw new ThbDepositNotReady();
}

export function prepareThbMint(
  chain: Pick<EvmOwnerChain, 'ownerAddress' | 'pendingNonce' | 'sign'>,
): OperationHandler {
  return async (db, job) => {
    if (job.topic !== 'thb.mint.v1')
      throw new Error('Unexpected THB mint topic.');

    const targets = await db.query(targetQuery, [
      job.operationId,
      thbMintKind,
      thbMintStep,
      false,
    ]);
    if (targets.length !== 1) throw new ThbDepositNotReady();
    const [target] = targets;
    await signOperationStep(
      db,
      String(target.step_id),
      chain,
      (nonce, keyRef) =>
        chain.sign(
          [target.address, BigInt(String(target.amount_base))],
          nonce,
          keyRef,
        ),
    );
  };
}

class ThbDepositNotReady extends Error {}
