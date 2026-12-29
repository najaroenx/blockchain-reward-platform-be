import {
  BeforeApplicationShutdown,
  Inject,
  Injectable,
  Logger,
  OnApplicationBootstrap,
} from '@nestjs/common';
import { setTimeout as wait } from 'node:timers/promises';
import { keccak256 } from 'ethers';
import { pointFactoryRuntimeHash, sandboxThbRuntimeHash } from '@app/contracts';
import { FinalityService } from '../finality/finality.service';
import {
  projectListingOperations,
  resolveListingProjectorDeployment,
} from '../projector/listing-operations';
import { projectMarketplaceCatalog } from '../projector/marketplace-catalog';
import { projectMerchantProvisions } from '../projector/merchant-provision';
import { applyDecodedEvents, ProjectorRejected } from '../projector/registry';
import { projectPointTypes } from '../projector/point-types';
import { projectThbReceipts } from '../projector/thb-mint';
import { ChainChanged, ChainReader } from './chain-reader';
import { canonicalHash, findForkBlock } from '../reorg/detect';
import { handleReorg } from '../reorg/handle';
import { IndexerLease } from './lease';
import { appendBlocks, BlockWithLogs } from './reader.store';
import { INDEXER_SETTINGS, IndexerSettings } from './settings';

@Injectable()
export class ReaderService
  implements OnApplicationBootstrap, BeforeApplicationShutdown
{
  private readonly logger = new Logger(ReaderService.name);
  private readonly shutdown = new AbortController();
  private running: Promise<void> | undefined;
  private lastPointStep = '';
  private lastReceiptStep = '';
  private lastListingReceiptStep = '';
  private lastMerchantReceiptStep = '';
  private deploymentVerified = false;

  constructor(
    private readonly chain: ChainReader,
    private readonly lease: IndexerLease,
    @Inject(INDEXER_SETTINGS) private readonly settings: IndexerSettings,
    private readonly finality: FinalityService,
  ) {}

  onApplicationBootstrap(): void {
    this.running = this.run();
  }

  async beforeApplicationShutdown(): Promise<void> {
    this.shutdown.abort();
    await this.running;
  }

  async pollOnce(): Promise<number> {
    const count = await this.lease.withCursor(async (client, cursor) => {
      const signal = AbortSignal.any([
        this.shutdown.signal,
        AbortSignal.timeout(
          this.settings.INDEXER_LEASE_SECONDS * 1_000 - 1_000,
        ),
      ]);
      const start = this.settings.INDEXER_START_BLOCK;
      if (!this.deploymentVerified) {
        await this.chain.assertNetwork(signal);
        if (
          cursor.hash &&
          (await canonicalHash(client, start)) !==
            this.settings.INDEXER_START_BLOCK_HASH
        ) {
          throw new ChainChanged(
            'Stored cursor has a different deployment anchor',
          );
        }
        if (
          this.settings.INDEXER_THB_MINT_ENABLED === 'true' &&
          keccak256(
            await this.chain.runtimeCode(
              this.settings.THB_CONTRACT_ADDRESS,
              signal,
            ),
          ) !== sandboxThbRuntimeHash
        )
          throw new ChainChanged('Unexpected THB runtime code');
        if (
          this.settings.INDEXER_POINT_TYPES_ENABLED === 'true' &&
          keccak256(
            await this.chain.runtimeCode(
              this.settings.POINT_FACTORY_ADDRESS,
              signal,
            ),
          ) !== pointFactoryRuntimeHash
        )
          throw new ChainChanged('Unexpected point Factory runtime code');
        this.deploymentVerified = true;
      }
      const head = await this.chain.head(signal);
      if (head < Math.max(start, cursor.block)) return 0;

      if (cursor.hash) {
        const tip = await this.chain.block(cursor.block, signal);
        if (tip.hash !== cursor.hash) {
          await this.chain.assertNetwork(signal);
          const forkBlock = await findForkBlock(
            client,
            this.chain,
            start,
            tip,
            signal,
          );
          const { id, outcome } = await handleReorg(
            client,
            this.lease.owner,
            forkBlock,
          );
          this.logger.warn({
            event: 'indexer_reorg',
            id,
            outcome,
            forkBlock,
            oldTip: cursor.block,
          });
          return 0;
        }
      }
      const first = Math.max(
        this.settings.INDEXER_START_BLOCK,
        cursor.block + 1,
      );
      const end = Math.min(head, first + this.settings.INDEXER_BATCH_SIZE - 1);
      let parent = cursor.hash;
      const batch: BlockWithLogs[] = [];
      for (let number = first; number <= end; number++) {
        const block = await this.chain.block(number, signal);
        if (
          (parent !== null && block.parentHash !== parent) ||
          (number === this.settings.INDEXER_START_BLOCK &&
            block.hash !== this.settings.INDEXER_START_BLOCK_HASH)
        ) {
          throw new ChainChanged(
            'Fetched blocks do not continue the verified chain',
          );
        }
        const logs = await this.chain.logs(block, signal);
        batch.push({ block, logs });
        parent = block.hash;
      }
      if (
        batch.length &&
        (await this.chain.block(end, signal)).hash !== parent
      ) {
        throw new ChainChanged('Chain changed while fetching the batch');
      }
      await appendBlocks(client, this.lease.owner, cursor, batch, {
        address: this.settings.INDEXER_CONTRACT_ADDRESS,
        abi: this.settings.INDEXER_CONTRACT_ABI,
      });
      if (batch.length) {
        this.logger.log({
          event: 'indexer_batch_committed',
          fromBlock: first,
          toBlock: end,
          events: batch.reduce((total, { logs }) => total + logs.length, 0),
        });
      }
      if (this.settings.INDEXER_THB_MINT_ENABLED === 'true') {
        this.lastReceiptStep = await projectThbReceipts(
          client,
          this.lease.owner,
          this.chain,
          this.settings,
          signal,
          this.lastReceiptStep,
        );
      }
      if (this.settings.INDEXER_POINT_TYPES_ENABLED === 'true') {
        this.lastPointStep = await projectPointTypes(
          client,
          this.lease.owner,
          this.chain,
          this.settings,
          signal,
          this.lastPointStep,
        );
      }
      const listingDeployment = resolveListingProjectorDeployment(
        this.settings,
      );
      if (listingDeployment) {
        this.lastListingReceiptStep = await projectListingOperations(
          client,
          this.lease.owner,
          this.chain,
          this.settings,
          listingDeployment,
          signal,
          this.lastListingReceiptStep,
        );
        const provisions = await projectMerchantProvisions(
          client,
          this.lease.owner,
          this.chain,
          this.settings.CHAIN_ID,
          listingDeployment,
          signal,
          this.lastMerchantReceiptStep,
        );
        this.lastMerchantReceiptStep = provisions.lastStepId;
        for (const rejection of provisions.rejected) {
          this.logger.warn({
            event: 'indexer_merchant_provision_rejected',
            ...rejection,
          });
        }
      }
      if (
        this.settings.INDEXER_CONTRACT_ABI &&
        !(
          this.settings.INDEXER_THB_MINT_ENABLED === 'true' &&
          this.settings.INDEXER_CONTRACT_ABI === 'THB'
        )
      ) {
        const applied = await applyDecodedEvents(client, this.lease.owner);
        if (applied)
          this.logger.log({ event: 'indexer_events_projected', applied });
        const finalized = await this.finality.finalize(
          client,
          this.lease.owner,
        );
        const couponAddress = this.settings.INDEXER_MARKETPLACE_COUPON_ADDRESS;
        const marketplaceAbi = this.settings.INDEXER_CONTRACT_ABI;
        if (
          couponAddress &&
          (marketplaceAbi === 'Marketplace' ||
            marketplaceAbi === 'MarketplaceUpgradeable')
        ) {
          await projectMarketplaceCatalog(
            client,
            this.lease.owner,
            this.chain,
            this.settings,
            marketplaceAbi,
            couponAddress,
            signal,
          );
        }
        if (finalized.events || finalized.operations) {
          this.logger.log({
            event: 'indexer_finality_committed',
            ...finalized,
          });
        }
      }
      return batch.length;
    });
    return count ?? 0;
  }

  private async run(): Promise<void> {
    const signal = this.shutdown.signal;
    while (!signal.aborted) {
      try {
        await this.pollOnce();
      } catch (error: unknown) {
        if (signal.aborted) return;
        if (error instanceof ProjectorRejected) {
          this.logger.warn({
            event: 'indexer_projector_rejected',
            reason: error.reason,
          });
        } else {
          this.logger.warn({
            event:
              error instanceof ChainChanged
                ? 'indexer_chain_changed'
                : 'indexer_poll_failed',
            errorType:
              error instanceof Error ? error.constructor.name : 'UnknownError',
          });
        }
      }
      await wait(this.settings.INDEXER_POLL_MS, undefined, { signal }).catch(
        (error: unknown) => {
          if (!signal.aborted) throw error;
        },
      );
    }
  }
}
