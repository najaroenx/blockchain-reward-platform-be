import { PointTokenFactoryAbi, pointFactoryRuntimeHash } from '@app/contracts';
import { hexlify, Interface, Transaction } from 'ethers';
import { PoolClient } from 'pg';
import { z } from 'zod';
import { EvmOwnerChain } from '../infrastructure/evm-owner-chain';
import { signOperationStep } from '../infrastructure/sign-operation-step';
import { OperationHandler } from '../runtime/outbox';

export const pointTypeCreateKind = 'POINT_TYPE_CREATE';
const stepName = 'deployPointToken';
const factory = new Interface(PointTokenFactoryAbi);

export function pointChainSettings(env: NodeJS.ProcessEnv) {
  if (
    env.APP_ENV === 'production' ||
    ![1337, 31337].includes(Number(env.POINT_CHAIN_ID))
  )
    throw new Error('Point deployment requires a local test chain.');
  return {
    ...env,
    RPC_URL: env.POINT_RPC_URL,
    CHAIN_ID: env.POINT_CHAIN_ID,
    CONTRACT_ADDRESS: env.POINT_FACTORY_ADDRESS,
    CONTRACT_RUNTIME_HASH: pointFactoryRuntimeHash,
    LOCAL_PRIVATE_KEY: env.POINT_LOCAL_PRIVATE_KEY,
  };
}

export function connectPointFactory(env: NodeJS.ProcessEnv) {
  return EvmOwnerChain.connect(pointChainSettings(env), factory, stepName);
}

const deployment = z.object({
  id: z.string(),
  name: z.string(),
  symbol: z.string(),
  nonce: z.string().nullable(),
});

const requestSql = `
  SELECT s.id, p.name, p.symbol, s.nonce::text
    FROM operation o
    JOIN operation_step s ON s.operation_id = o.id
    JOIN point_type p ON p.id = o.subject_id
    JOIN merchant m ON m.id = p.merchant_id
    JOIN wallet w ON w.owner_kind = 'MERCHANT' AND w.owner_id = m.id
   WHERE o.id = $1 AND o.kind = $2 AND o.status IN ('PENDING', 'ORPHANED')
     AND o.actor_scope = 'merchant:' || m.id
     AND p.status = 'REQUESTED' AND p.decimals = 18
     AND m.status = 'ACTIVE' AND w.status = 'LIVE'
     AND w.address ~ '^0x[0-9a-f]{40}$' AND w.address <> '0x' || repeat('0',40)
     AND o.payload::jsonb @> jsonb_build_object(
       'pointTypeId', p.id, 'merchantId', m.id, 'name', p.name, 'symbol', p.symbol)
     AND s.name = $3 AND s.step_index = 1 AND s.status = o.status
`;
const lockRequest = ' FOR UPDATE OF o, s FOR SHARE OF p, m, w';
const unsignedRequest =
  requestSql +
  `
     AND s.raw_tx IS NULL AND s.tx_hash IS NULL AND s.nonce IS NULL
     AND EXISTS (
       SELECT 1 FROM outbox q WHERE q.id = $4 AND q.operation_id = o.id
         AND q.topic = 'point-type.create.v1' AND q.payload::jsonb = o.payload::jsonb
         AND q.sent_at IS NULL)` +
  lockRequest;
const signedRequest = requestSql + ' AND s.raw_tx IS NOT NULL' + lockRequest;

export function preparePointType(
  chain: Pick<EvmOwnerChain, 'ownerAddress' | 'pendingNonce' | 'sign'>,
): OperationHandler {
  return async (db, job) => {
    if (job.topic !== 'point-type.create.v1')
      throw new Error('Unexpected point type topic.');
    const targets = await db.query(unsignedRequest, [
      job.operationId,
      pointTypeCreateKind,
      stepName,
      job.outboxId,
    ]);
    if (targets.length !== 1) throw new PointDeploymentMismatch();
    const target = deployment.parse(targets[0]);
    await signOperationStep(db, target.id, chain, (nonce, keyRef) =>
      chain.sign([target.name, target.symbol], nonce, keyRef),
    );
  };
}

async function verifySignedDeployment(
  client: PoolClient,
  operationId: string,
  raw: Buffer,
) {
  const { rows } = await client.query(signedRequest, [
    operationId,
    pointTypeCreateKind,
    stepName,
  ]);
  if (rows.length !== 1) throw new PointDeploymentMismatch();
  const target = deployment.parse(rows[0]);
  const tx = Transaction.from(hexlify(raw));
  if (
    String(tx.nonce) !== target.nonce ||
    tx.data !==
      factory.encodeFunctionData(stepName, [target.name, target.symbol])
  )
    throw new PointDeploymentMismatch();
}

export function pointDeployment(signerAddress: string) {
  return {
    kind: pointTypeCreateKind,
    stepName,
    signerAddress,
    logPrefix: 'point_type',
    verify: verifySignedDeployment,
    recoverOrphaned: true,
  };
}

class PointDeploymentMismatch extends Error {}
