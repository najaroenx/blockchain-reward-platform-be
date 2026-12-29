import { Inject, Injectable } from '@nestjs/common';
import { z } from 'zod';
import { address, hash, INDEXER_SETTINGS, IndexerSettings } from './settings';

const quantity = z
  .string()
  .regex(/^0x(?:0|[1-9a-f][0-9a-f]*)$/i)
  .transform((value) => Number(BigInt(value)))
  .pipe(z.number().int().nonnegative());
const blockSchema = z.object({
  number: quantity,
  hash,
  parentHash: hash,
  timestamp: quantity.pipe(z.number().max(8_640_000_000_000)),
  transactions: z.array(hash),
});
const logSchema = z.object({
  address,
  blockHash: hash,
  blockNumber: quantity,
  transactionHash: hash,
  logIndex: quantity.pipe(z.number().max(2_147_483_647)),
  topics: z.array(hash).max(4),
  data: z.string().regex(/^0x(?:[0-9a-f]{2})*$/i),
  removed: z.literal(false),
});
const rpcResponse = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.literal(1),
  result: z.unknown(),
});

export type ChainBlock = z.infer<typeof blockSchema>;
export type ChainLog = z.infer<typeof logSchema>;
export class ChainChanged extends Error {}

@Injectable()
export class ChainReader {
  constructor(
    @Inject(INDEXER_SETTINGS) private readonly settings: IndexerSettings,
  ) {}

  async assertNetwork(signal: AbortSignal): Promise<void> {
    const chainId = quantity.parse(
      await this.request('eth_chainId', [], signal),
    );
    if (chainId !== this.settings.CHAIN_ID) {
      throw new ChainChanged('RPC does not match the configured chain ID');
    }
  }

  async head(signal: AbortSignal): Promise<number> {
    return quantity.parse(await this.request('eth_blockNumber', [], signal));
  }

  async callAt(
    to: string,
    data: string,
    blockHash: string,
    signal: AbortSignal,
  ): Promise<string> {
    return z
      .string()
      .regex(/^0x(?:[0-9a-f]{2})+$/i)
      .parse(
        await this.request(
          'eth_call',
          [
            { to, data },
            { blockHash, requireCanonical: true },
          ],
          signal,
        ),
      );
  }

  async block(number: number, signal: AbortSignal): Promise<ChainBlock> {
    const value = await this.request(
      'eth_getBlockByNumber',
      [`0x${number.toString(16)}`, false],
      signal,
    );
    if (value === null)
      throw new ChainChanged('Requested block is no longer available');
    const block = blockSchema.parse(value);
    if (block.number !== number)
      throw new ChainChanged('RPC returned a different block height');
    return block;
  }

  async logs(block: ChainBlock, signal: AbortSignal): Promise<ChainLog[]> {
    const address = this.settings.INDEXER_CONTRACT_ADDRESS;
    const logs = z
      .array(logSchema)
      .parse(
        await this.request(
          'eth_getLogs',
          [{ blockHash: block.hash, address }],
          signal,
        ),
      );
    const transactions = new Set(block.transactions);
    if (
      logs.some(
        (log) =>
          log.blockNumber !== block.number ||
          log.blockHash !== block.hash ||
          log.address !== address ||
          !transactions.has(log.transactionHash),
      )
    ) {
      throw new ChainChanged(
        'RPC returned logs outside the requested block or address',
      );
    }
    return logs.sort((left, right) => left.logIndex - right.logIndex);
  }

  async eventLogs(
    address: string,
    topic: string,
    from: number,
    to: number,
    signal: AbortSignal,
  ) {
    const logs = z.array(logSchema).parse(
      await this.request(
        'eth_getLogs',
        [
          {
            address,
            topics: [topic],
            fromBlock: '0x' + from.toString(16),
            toBlock: '0x' + to.toString(16),
          },
        ],
        signal,
      ),
    );
    if (
      logs.some(
        (log) =>
          log.address !== address ||
          log.topics[0] !== topic ||
          log.blockNumber < from ||
          log.blockNumber > to,
      )
    ) {
      throw new ChainChanged(
        'RPC returned logs outside the requested event range',
      );
    }
    return logs;
  }

  async runtimeCode(contract: string, signal: AbortSignal) {
    return z
      .string()
      .regex(/^0x(?:[0-9a-f]{2})+$/i)
      .parse(await this.request('eth_getCode', [contract, 'latest'], signal));
  }

  async receipt(txHash: string, signal: AbortSignal) {
    const value = await this.request(
      'eth_getTransactionReceipt',
      [txHash],
      signal,
    );
    if (value === null) return null;
    return z
      .object({
        logs: z.array(logSchema),
        transactionHash: hash.refine((value) => value === txHash),
        blockNumber: quantity,
        blockHash: hash,
        from: address,
        to: address,
        status: quantity.pipe(z.number().min(0).max(1)),
      })
      .parse(value);
  }

  private async request(
    method: string,
    params: unknown[],
    signal: AbortSignal,
  ): Promise<unknown> {
    const response = await fetch(this.settings.RPC_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal,
      redirect: 'error',
    });
    if (!response.ok)
      throw new Error(`Indexer RPC request failed for ${method}`);
    return rpcResponse.parse(await response.json()).result;
  }
}
