import { DynamicModule, Module } from '@nestjs/common';
import { FinalityService } from '../finality/finality.service';
import { ChainReader } from './chain-reader';
import { IndexerLease } from './lease';
import { ReaderService } from './reader.service';
import { INDEXER_SETTINGS, indexerSettings } from './settings';

@Module({})
export class ReaderModule {
  static configure(env: NodeJS.ProcessEnv): DynamicModule {
    return {
      module: ReaderModule,
      providers: [
        { provide: INDEXER_SETTINGS, useValue: indexerSettings(env) },
        ChainReader,
        IndexerLease,
        ReaderService,
        FinalityService,
      ],
    };
  }
}
