import {
  isTerminal,
  latestHistoryEvent,
  OperationDetail,
  OperationSummary,
} from '../domain/operation-history';
import {
  OperationHistoryUnavailable,
  OperationNotFound,
} from './operation-read.exceptions';
import {
  OperationCursor,
  OperationQuery,
  OperationReader,
  OperationViewer,
} from './ports/operation-reader.port';

export class OperationHistoryUseCase {
  constructor(private readonly reader: OperationReader) {}

  async detail(
    viewer: OperationViewer,
    operationId: string,
  ): Promise<OperationDetail> {
    const operation = await this.reader.find(viewer, operationId);
    if (!operation) throw new OperationNotFound();

    const latest = latestHistoryEvent(operation);
    if (!latest) throw new OperationHistoryUnavailable();

    return {
      ...operation,
      eventSeq: latest.seq,
      terminal: isTerminal(latest.toStatus),
    };
  }

  async list(
    viewer: OperationViewer,
    query: OperationQuery,
  ): Promise<{
    items: OperationSummary[];
    nextCursor: OperationCursor | null;
  }> {
    const rows = await this.reader.list(viewer, {
      ...query,
      limit: query.limit + 1,
    });
    const items = rows.slice(0, query.limit);
    const last = items.at(-1);
    return {
      items,
      nextCursor:
        last && rows.length > query.limit
          ? { createdAt: last.createdAt, operationId: last.operationId }
          : null,
    };
  }
}
