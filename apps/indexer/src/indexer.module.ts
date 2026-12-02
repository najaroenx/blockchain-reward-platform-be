import { DynamicModule, Module } from '@nestjs/common';
import { IndexerController } from './indexer.controller';
import { IndexerService } from './indexer.service';
import { ReaderModule } from './reader/reader.module';

@Module({
  imports: [],
  controllers: [IndexerController],
  providers: [IndexerService],
})
export class IndexerModule {
  static withReader(env: NodeJS.ProcessEnv): DynamicModule {
    return { module: IndexerModule, imports: [ReaderModule.configure(env)] };
  }
}
