import {
  OperationKind,
  OperationRecord,
  OperationStatus,
  OperationSummary,
} from '../../domain/operation-history';

export interface OperationViewer {
  readonly subjectKind: string;
  readonly subjectId: string;
  readonly sessionId: string;
}

export interface OperationCursor {
  readonly createdAt: string;
  readonly operationId: string;
}

export interface OperationQuery {
  readonly status?: OperationStatus;
  readonly kind?: OperationKind;
  readonly cursor?: OperationCursor;
  readonly limit: number;
}

export abstract class OperationReader {
  abstract find(
    viewer: OperationViewer,
    operationId: string,
  ): Promise<OperationRecord | null>;

  abstract list(
    viewer: OperationViewer,
    query: OperationQuery,
  ): Promise<readonly OperationSummary[]>;
}
