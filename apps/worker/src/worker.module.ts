import { DynamicModule, Module, Provider } from '@nestjs/common';
import { PostgresOutboxRepository } from './infrastructure/postgres-outbox.repository';
import { HandlerRegistry } from './runtime/handler.registry';
import { OperationHandler, OutboxRepository } from './runtime/outbox';
import { WorkerSettings } from './runtime/settings';
import { WorkerService } from './worker.service';

@Module({})
export class WorkerModule {
  static register(
    handlers: ReadonlyMap<string, OperationHandler>,
    env: NodeJS.ProcessEnv = process.env,
    featureProviders: Provider[] = [],
  ): DynamicModule {
    const registry = new HandlerRegistry(handlers);
    return {
      module: WorkerModule,
      providers: [
        { provide: HandlerRegistry, useValue: registry },
        {
          provide: WorkerSettings,
          useValue: WorkerSettings.fromEnvironment(env),
        },
        { provide: OutboxRepository, useClass: PostgresOutboxRepository },
        ...featureProviders,
        WorkerService,
      ],
    };
  }
}
