import { OperationHandler } from './outbox';

export class HandlerRegistry {
  private readonly handlers: ReadonlyMap<string, OperationHandler>;

  constructor(handlers: ReadonlyMap<string, OperationHandler>) {
    this.handlers = new Map(handlers);
    if (this.handlers.size === 0) {
      throw new Error(
        'Worker requires at least one registered operation handler.',
      );
    }
  }

  get kinds(): string[] {
    return [...this.handlers.keys()];
  }

  get(kind: string): OperationHandler {
    const handler = this.handlers.get(kind);
    if (!handler) throw new Error('Claimed job has no registered handler.');
    return handler;
  }
}
