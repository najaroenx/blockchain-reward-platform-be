import { PointTokenAbi } from '@app/contracts';
import {
  BeforeApplicationShutdown,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import { AbiCoder, hexlify, Interface, isError, Transaction } from 'ethers';
import { setTimeout as wait } from 'node:timers/promises';
import { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { EvmOwnerChain } from '../infrastructure/evm-owner-chain';
import { postgresTransaction } from '../infrastructure/postgres-transaction';
import { signOperationStep } from '../infrastructure/sign-operation-step';
import { pointChainSettings } from './deploy-point-token';

const token = new Interface(PointTokenAbi);
const method = 'configureBusiness';
const tokenRuntimeHash =
  '0xb02031e55854409fc1f897b6f1cbbf64956a6c1248dc36c6d3b2c7e0044b4d5d';
const coder = AbiCoder.defaultAbiCoder();

const targetSchema = z.object({
  id: z.string(),
  operation_id: z.string(),
  contract_address: z.string(),
  owner: z.string(),
  business_model: z.union([
    z.literal(1),
    z.literal(2),
    z.literal(3),
    z.literal(4),
  ]),
  lot_policy: z.enum(['FEFO_ONLY', 'USER_SELECT']).nullable(),
  program_start_at: z.date().nullable(),
  program_expire_at: z.date().nullable(),
  nonce: z.string().nullable(),
  tx_hash: z.string().nullable(),
  raw_tx: z.instanceof(Buffer).nullable(),
});

export function configurationArgs(
  point: Pick<
    z.infer<typeof targetSchema>,
    'business_model' | 'lot_policy' | 'program_start_at' | 'program_expire_at'
  >,
) {
  if (point.business_model === 1) {
    const seconds = [point.program_start_at, point.program_expire_at].map(
      (date) => date?.getTime() / 1000,
    );
    if (!seconds.every(Number.isSafeInteger))
      throw new Error('Invalid point dates.');
    return [1, coder.encode(['uint256', 'uint256'], seconds)] as const;
  }
  if (!point.lot_policy) throw new Error('Missing point transfer policy.');
  return [
    point.business_model,
    coder.encode(['uint8'], [point.lot_policy === 'FEFO_ONLY' ? 0 : 1]),
  ] as const;
}

const selectTarget = `
  SELECT s.id, o.id AS operation_id, c.contract_address, lower(d.signer_address) AS owner,
         p.business_model, p.lot_policy, p.program_start_at, p.program_expire_at,
         s.nonce::text, s.tx_hash, s.raw_tx
    FROM operation o
    JOIN operation_step s ON s.operation_id=o.id AND s.step_index=2 AND s.name='configureBusiness'
    JOIN operation_step d ON d.operation_id=o.id AND d.step_index=1 AND d.name='deployPointToken'
    JOIN signer r ON r.address=d.signer_address AND r.enabled
    JOIN point_type p ON p.id=o.subject_id
    JOIN point_type_chain c ON c.point_type_id=p.id AND c.deployed_tx_hash=d.tx_hash
    JOIN chain_event e ON e.operation_id=o.id AND e.tx_hash=d.tx_hash AND e.address=$1
    JOIN merchant m ON m.id=p.merchant_id
    JOIN wallet w ON w.owner_kind='MERCHANT' AND w.owner_id=m.id
   WHERE o.kind='POINT_TYPE_CREATE' AND o.status IN ('SUBMITTED','ORPHANED')
     AND s.status IN ('PENDING','ORPHANED') AND d.status='FINALIZED'
     AND (s.raw_tx IS NULL OR s.signer_address=d.signer_address)
     AND o.actor_scope='merchant:' || m.id AND m.status='ACTIVE'
     AND w.status='LIVE' AND w.address ~ '^0x[0-9a-f]{40}$' AND w.address <> '0x' || repeat('0',40)
     AND p.status='REQUESTED' AND p.decimals=18 AND c.business_model IS NULL
     AND e.event_name='TokenDeployed' AND e.finalized_at IS NOT NULL AND e.orphaned_at IS NULL
     AND e.block_number=c.deployed_block AND e.args->>'tokenAddress'=c.contract_address
     AND e.args->>'deployer'=lower(d.signer_address) AND e.args->>'name'=p.name AND e.args->>'symbol'=p.symbol
     AND o.payload::jsonb @> jsonb_build_object('merchantId',m.id,'pointTypeId',p.id,'name',p.name,'symbol',p.symbol)
     AND o.payload->'business'->>'model'=p.business_model::text
     AND (CASE WHEN p.business_model=1 THEN
         (o.payload->'business'->>'programStartAt')::timestamptz=p.program_start_at AND
         (o.payload->'business'->>'programExpireAt')::timestamptz=p.program_expire_at
       ELSE o.payload->'business'->>'lotPolicy'=p.lot_policy END)
     AND ($2::text IS NULL OR s.id=$2)
   ORDER BY s.id <= $3, s.id
   LIMIT 1 FOR UPDATE OF s,o SKIP LOCKED FOR SHARE OF d,p,c,m,w,e`;

export class PointConfigurationWorker
  implements
    OnApplicationBootstrap,
    BeforeApplicationShutdown,
    OnApplicationShutdown
{
  private readonly pool: Pool;
  private readonly logger = new Logger(PointConfigurationWorker.name);
  private readonly stop = new AbortController();
  private running: Promise<void> | undefined;
  private after = '';

  constructor(databaseUrl: string, private readonly env: NodeJS.ProcessEnv) {
    this.pool = new Pool({
      connectionString: databaseUrl,
      max: 1,
      connectionTimeoutMillis: 3000,
    });
    this.pool.on('error', () =>
      this.logger.warn('Point configuration database connection lost'),
    );
  }

  onApplicationBootstrap() {
    this.running = this.run();
  }

  async beforeApplicationShutdown() {
    this.stop.abort();
    await this.running;
  }

  async onApplicationShutdown() {
    await this.pool.end();
  }

  private async run() {
    const signal = this.stop.signal;
    while (!signal.aborted) {
      try {
        if (await this.runOnce()) continue;
      } catch {
        this.logger.warn({
          event: 'point_configuration_retry',
          stepId: this.after,
        });
      }
      await wait(1000, undefined, { signal }).catch((error: unknown) => {
        if (!signal.aborted) throw error;
      });
    }
  }

  private async target(client: PoolClient, id: string | null) {
    const { rows } = await client.query(selectTarget, [
      this.env.POINT_FACTORY_ADDRESS.toLowerCase(),
      id,
      this.after,
    ]);
    if (!rows.length) return;
    this.after = rows[0].id;
    return targetSchema.parse(rows[0]);
  }

  async runOnce(): Promise<boolean> {
    let chain: EvmOwnerChain;
    try {
      const prepared = await postgresTransaction(this.pool, async (client) => {
        const target = await this.target(client, null);
        if (!target) return;
        chain = await EvmOwnerChain.connect(
          {
            ...pointChainSettings(this.env),
            CONTRACT_ADDRESS: target.contract_address,
            CONTRACT_RUNTIME_HASH: tokenRuntimeHash,
          },
          token,
          method,
        );
        if (chain.ownerAddress.toLowerCase() !== target.owner)
          throw new Error('Unexpected point owner.');
        if (!target.raw_tx) {
          if (target.nonce !== null || target.tx_hash !== null)
            throw new Error('Incomplete signed configuration.');
          try {
            await signOperationStep(
              {
                query: async (sql, parameters = []) =>
                  (
                    await client.query(sql, [...parameters])
                  ).rows,
              },
              target.id,
              chain,
              (nonce, keyRef) =>
                chain.sign(configurationArgs(target), nonce, keyRef),
            );
          } catch (error) {
            if (
              !isError(error, 'CALL_EXCEPTION') ||
              error.action !== 'estimateGas' ||
              !error.data
            )
              throw error;
            await client.query(
              "UPDATE operation SET status='MANUAL_REVIEW',error_note='Point configuration simulation reverted' WHERE id=$1",
              [target.operation_id],
            );
            return;
          }
        }
        return target;
      });
      if (!prepared) return false;
      return await postgresTransaction(this.pool, async (client) => {
        const target = await this.target(client, prepared.id);
        if (!target || !target.raw_tx) return false;
        const tx = Transaction.from(hexlify(target.raw_tx));
        if (
          target.contract_address !== prepared.contract_address ||
          target.owner !== prepared.owner ||
          String(tx.nonce) !== target.nonce ||
          tx.data !==
            token.encodeFunctionData(method, configurationArgs(target))
        )
          throw new Error('Unexpected signed point configuration.');
        await chain.broadcast(target.raw_tx, target.tx_hash);
        await client.query(
          "UPDATE operation_step SET status='SUBMITTED', submitted_at=clock_timestamp() WHERE id=$1",
          [target.id],
        );
        await client.query(
          "SELECT set_config('app.operation_event_tx_hash',$1,true)",
          [target.tx_hash],
        );
        await client.query(
          "UPDATE operation SET status='SUBMITTED' WHERE id=$1 AND status='ORPHANED'",
          [target.operation_id],
        );
        return true;
      });
    } finally {
      chain?.close();
    }
  }
}
