import { PointTokenAbi, PointTokenFactoryAbi } from '@app/contracts';
import { AbiCoder, hexlify, Interface, Transaction, ZeroAddress } from 'ethers';
import { PoolClient } from 'pg';
import { ChainLog, ChainReader } from '../reader/chain-reader';
import { assertIndexerLease, indexerTransaction } from '../reader/lease';
import { storeChainLog } from '../reader/reader.store';
import { IndexerSettings } from '../reader/settings';
import { ProjectorRejected } from './registry';

const factory = new Interface(PointTokenFactoryAbi);
const token = new Interface(PointTokenAbi);
const deployed = factory.getEvent('TokenDeployed');
const configured = token.getEvent('BusinessConfigured');
const coder = AbiCoder.defaultAbiCoder();

interface Step {
  id: string;
  operation_id: string;
  point_id: string;
  name: string;
  symbol: string;
  signer: string;
  raw_tx: Buffer;
  tx_hash: string;
  status: 'SUBMITTED' | 'FINALIZED';
  contract_address: string | null;
  deployed_block: string | null;
  final_block: string;
}

async function finalTime(client: PoolClient, height: number, hash: string) {
  const { rows } = await client.query<{ timestamp: Date }>(
    `SELECT b.timestamp FROM raw_block b, indexer_cursor c
      WHERE b.block_number=$1 AND b.block_hash=$2 AND b.orphaned_at IS NULL
        AND c.id='main' AND b.block_number <= c.last_block-f_finality_depth(now())`,
    [height, hash],
  );
  return rows[0]?.timestamp;
}

async function saveEvent(
  client: PoolClient,
  step: Step,
  log: ChainLog,
  time: Date,
  name: string,
  args: Record<string, string>,
) {
  await storeChainLog(client, log, time);
  await client.query(
    `UPDATE chain_event SET event_name=$3, args=$4, decode_status='DECODED'
      WHERE tx_hash=$1 AND log_index=$2 AND orphaned_at IS NULL AND applied_at IS NULL`,
    [log.transactionHash, log.logIndex, name, JSON.stringify(args)],
  );
  const result = await client.query(
    `UPDATE chain_event SET operation_id=$3, applied_at=coalesce(applied_at,now()), finalized_at=coalesce(finalized_at,now())
      WHERE tx_hash=$1 AND log_index=$2 AND orphaned_at IS NULL AND event_name=$4
        AND (operation_id IS NULL OR operation_id=$3)`,
    [log.transactionHash, log.logIndex, step.operation_id, name],
  );
  if (!result.rowCount) throw new ProjectorRejected('point_event_conflict');
}

async function projectDeployment(
  client: PoolClient,
  owner: string,
  chain: ChainReader,
  settings: IndexerSettings,
  signal: AbortSignal,
  step: Step,
) {
  const tx = Transaction.from(hexlify(step.raw_tx));
  if (
    tx.hash !== step.tx_hash ||
    tx.from?.toLowerCase() !== step.signer ||
    tx.chainId !== BigInt(settings.CHAIN_ID) ||
    tx.to?.toLowerCase() !== settings.POINT_FACTORY_ADDRESS ||
    tx.value !== 0n ||
    tx.data !==
      factory.encodeFunctionData('deployPointToken', [step.name, step.symbol])
  )
    return;
  const receipt = await chain.receipt(step.tx_hash, signal);
  if (
    !receipt ||
    receipt.transactionHash !== step.tx_hash ||
    receipt.to !== settings.POINT_FACTORY_ADDRESS ||
    receipt.from !== step.signer ||
    receipt.blockNumber > Number(step.final_block)
  )
    return;

  await indexerTransaction(client, owner, async () => {
    const time = await finalTime(
      client,
      receipt.blockNumber,
      receipt.blockHash,
    );
    if (!time) return;
    const locked = await client.query(
      `SELECT 1 FROM operation_step s JOIN operation o ON s.operation_id=o.id
       JOIN point_type p ON p.id=o.subject_id
       WHERE s.id=$1 AND s.tx_hash=$2 AND s.status=$3 AND o.status=s.status
         AND p.id=$4 AND p.name=$5 AND p.symbol=$6 FOR UPDATE OF s,o,p`,
      [
        step.id,
        step.tx_hash,
        step.status,
        step.point_id,
        step.name,
        step.symbol,
      ],
    );
    if (!locked.rowCount) return;
    await client.query(
      `SELECT set_config('app.operation_event_tx_hash',$1,true),
      set_config('app.operation_event_metadata',$2,true)`,
      [
        step.tx_hash,
        JSON.stringify({
          blockHash: receipt.blockHash,
          blockNumber: receipt.blockNumber,
        }),
      ],
    );
    if (receipt.status === 0) {
      if (step.status !== 'SUBMITTED') return;
      await client.query(
        "UPDATE operation_step SET status='CHAIN_REVERTED' WHERE id=$1",
        [step.id],
      );
      await client.query(
        "UPDATE operation SET status='CHAIN_REVERTED',error_note='Point deployment reverted' WHERE id=$1",
        [step.operation_id],
      );
      await client.query(
        "UPDATE point_type SET status='FAILED' WHERE id=$1 AND status='REQUESTED'",
        [step.point_id],
      );
      await assertIndexerLease(client, owner);
      return;
    }
    const logs = receipt.logs.filter(
      (log) =>
        log.address === receipt.to && log.topics[0] === deployed.topicHash,
    );
    const [log] = logs;
    if (
      logs.length !== 1 ||
      log.transactionHash !== step.tx_hash ||
      log.blockHash !== receipt.blockHash ||
      log.blockNumber !== receipt.blockNumber
    )
      return;
    const [address, name, symbol, deployer] = factory.decodeEventLog(
      deployed,
      log.data,
      log.topics,
    );
    if (
      address === ZeroAddress ||
      name !== step.name ||
      symbol !== step.symbol ||
      deployer.toLowerCase() !== step.signer
    )
      return;
    const tokenAddress = address.toLowerCase();
    await saveEvent(client, step, log, time, 'TokenDeployed', {
      tokenAddress,
      name,
      symbol,
      deployer: step.signer,
    });
    await client.query(
      `INSERT INTO point_type_chain (point_type_id,contract_address,deployed_block,deployed_tx_hash,applied_at)
       VALUES ($1,$2,$3,$4,$5)`,
      [step.point_id, tokenAddress, log.blockNumber, step.tx_hash, time],
    );
    if (step.status === 'SUBMITTED') {
      await client.query(
        "UPDATE operation_step SET status='FINALIZED',confirmed_at=$2,finalized_at=now() WHERE id=$1",
        [step.id, time],
      );
      await client.query(
        "UPDATE operation SET status='CONFIRMED' WHERE id=$1",
        [step.operation_id],
      );
      await client.query(
        "UPDATE operation SET status='FINALIZED' WHERE id=$1",
        [step.operation_id],
      );
    }
    await assertIndexerLease(client, owner);
  });
}

async function projectConfiguration(
  client: PoolClient,
  owner: string,
  chain: ChainReader,
  signal: AbortSignal,
  step: Step,
) {
  const address = step.contract_address;
  const logs = await chain.eventLogs(
    address,
    configured.topicHash,
    Number(step.deployed_block),
    Number(step.final_block),
    signal,
  );
  const [log] = logs;
  if (
    logs.length !== 1 ||
    log.address !== address ||
    log.topics[0] !== configured.topicHash
  )
    return;
  const [model, config] = token.decodeEventLog(
    configured,
    log.data,
    log.topics,
  );
  async function read(field: string): Promise<bigint> {
    const data = await chain.callAt(
      address,
      token.encodeFunctionData(field),
      log.blockHash,
      signal,
    );
    return token.decodeFunctionResult(field, data)[0];
  }
  const [state, business] = await Promise.all([
    read('state'),
    read('business'),
  ]);
  if (state !== 1n || business !== model || business < 1n || business > 4n)
    return;
  let start: Date | null = null,
    expiry: Date | null = null,
    policy: string | null = null;
  if (business === 1n) {
    const dates = await Promise.all([read('startDate'), read('expireDate')]);
    if (coder.encode(['uint256', 'uint256'], dates) !== config) return;
    [start, expiry] = dates.map((seconds) => new Date(Number(seconds) * 1000));
  } else {
    const value = await read('transferPolicy');
    if (value > 1n || coder.encode(['uint8'], [value]) !== config) return;
    policy = value === 0n ? 'FEFO_ONLY' : 'USER_SELECT';
  }
  await indexerTransaction(client, owner, async () => {
    const time = await finalTime(client, log.blockNumber, log.blockHash);
    if (!time) return;
    const result = await client.query(
      `UPDATE point_type_chain SET business_model=$3,program_start_at=$4,program_expire_at=$5,
        lot_policy=$6,configured_block=$7,configured_tx_hash=$8
       WHERE point_type_id=$1 AND contract_address=$2 AND business_model IS NULL`,
      [
        step.point_id,
        address,
        Number(model),
        start,
        expiry,
        policy,
        log.blockNumber,
        log.transactionHash,
      ],
    );
    if (!result.rowCount) return;
    await saveEvent(client, step, log, time, 'BusinessConfigured', {
      business: String(model),
      config,
    });
    const { rows } = await client.query<{ mismatch: string }>(
      `SELECT concat_ws(', ',
         CASE WHEN p.business_model IS DISTINCT FROM c.business_model THEN 'business_model' END,
         CASE WHEN p.program_start_at IS DISTINCT FROM c.program_start_at THEN 'program_start_at' END,
         CASE WHEN p.program_expire_at IS DISTINCT FROM c.program_expire_at THEN 'program_expire_at' END,
         CASE WHEN p.lot_policy IS DISTINCT FROM c.lot_policy THEN 'lot_policy' END) AS mismatch
       FROM point_type p JOIN point_type_chain c ON p.id=c.point_type_id
       WHERE p.id=$1 FOR UPDATE OF p`,
      [step.point_id],
    );
    if (rows[0].mismatch) {
      await client.query('UPDATE operation SET error_note=$2 WHERE id=$1', [
        step.operation_id,
        'Point configuration mismatch: ' + rows[0].mismatch,
      ]);
    } else {
      await client.query(
        "UPDATE point_type SET status='LIVE',live_at=$2 WHERE id=$1 AND status='REQUESTED'",
        [step.point_id, time],
      );
    }
    await assertIndexerLease(client, owner);
  });
}

export async function projectPointTypes(
  client: PoolClient,
  owner: string,
  chain: ChainReader,
  settings: IndexerSettings,
  signal: AbortSignal,
  after: string,
) {
  const { rows } = await client.query<Step>(
    `SELECT s.id,s.operation_id,p.id AS point_id,p.name,p.symbol,lower(s.signer_address) AS signer,s.raw_tx,s.tx_hash,s.status,
            c.contract_address,c.deployed_block,i.last_block-f_finality_depth(now()) AS final_block
       FROM operation_step s JOIN operation o ON o.id=s.operation_id
       JOIN point_type p ON p.id=o.subject_id
       LEFT JOIN point_type_chain c ON c.point_type_id=p.id
       JOIN indexer_cursor i ON i.id='main'
      WHERE o.kind='POINT_TYPE_CREATE' AND o.actor_scope='merchant:' || p.merchant_id
        AND s.step_index=1 AND s.name='deployPointToken' AND s.status=o.status
        AND s.status IN ('SUBMITTED','FINALIZED') AND s.tx_hash IS NOT NULL
        AND (c.point_type_id IS NULL OR (c.deployed_tx_hash=s.tx_hash AND s.status='FINALIZED' AND c.business_model IS NULL
            AND EXISTS (SELECT 1 FROM chain_event e WHERE e.operation_id=o.id AND e.tx_hash=s.tx_hash
                        AND e.address=$2 AND e.event_name='TokenDeployed' AND e.finalized_at IS NOT NULL
                        AND e.args->>'tokenAddress'=c.contract_address AND e.orphaned_at IS NULL)))
        AND s.id>$1 ORDER BY s.id LIMIT 10`,
    [after, settings.POINT_FACTORY_ADDRESS],
  );
  for (const step of rows) {
    if (Number(step.final_block) < 1) continue;
    if (!step.contract_address)
      await projectDeployment(client, owner, chain, settings, signal, step);
    else if (Number(step.deployed_block) <= Number(step.final_block))
      await projectConfiguration(client, owner, chain, signal, step);
  }
  return rows.length === 10 ? rows.at(-1).id : '';
}
