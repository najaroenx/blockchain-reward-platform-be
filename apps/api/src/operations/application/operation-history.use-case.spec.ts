import { OperationRecord, OperationSummary } from '../domain/operation-history';
import { OperationHistoryUseCase } from './operation-history.use-case';
import {
  OperationHistoryUnavailable,
  OperationNotFound,
} from './operation-read.exceptions';
import { OperationReader } from './ports/operation-reader.port';

class FakeOperationReader extends OperationReader {
  record: OperationRecord | null = null;
  rows: OperationSummary[] = [];

  async find(): Promise<OperationRecord | null> {
    return this.record;
  }

  async list(): Promise<OperationSummary[]> {
    return this.rows;
  }
}

const viewer = {
  subjectKind: 'CUSTOMER',
  subjectId: 'cus_owner',
  sessionId: 'ses_owner',
};
const createdAt = '2026-01-01T00:00:00.000001Z';

describe('OperationHistoryUseCase', () => {
  let reader: FakeOperationReader;
  let useCase: OperationHistoryUseCase;

  beforeEach(() => {
    reader = new FakeOperationReader();
    useCase = new OperationHistoryUseCase(reader);
  });

  it('treats an absent scoped operation as not found', async () => {
    await expect(useCase.detail(viewer, 'op_unknown')).rejects.toBeInstanceOf(
      OperationNotFound,
    );
  });

  it('rejects a history with a missing event', async () => {
    reader.record = {
      operationId: 'op_gap',
      kind: 'THB_MINT',
      status: 'SUBMITTED',
      createdAt,
      finalizedAt: null,
      errorNote: null,
      steps: [],
      events: [
        {
          seq: 1,
          fromStatus: null,
          toStatus: 'PENDING',
          actor: 'SYSTEM',
          txHash: null,
          createdAt,
        },
        {
          seq: 3,
          fromStatus: 'PENDING',
          toStatus: 'SUBMITTED',
          actor: 'SYSTEM',
          txHash: null,
          createdAt,
        },
      ],
    };

    await expect(useCase.detail(viewer, 'op_gap')).rejects.toBeInstanceOf(
      OperationHistoryUnavailable,
    );
  });

  it('includes a worker retry event even though the operation status is unchanged', async () => {
    const event = {
      actor: 'SYSTEM',
      toStatus: 'PENDING',
      txHash: null,
      createdAt,
    } as const;
    reader.record = {
      operationId: 'op_retry',
      kind: 'THB_MINT',
      status: 'PENDING',
      createdAt,
      finalizedAt: null,
      errorNote: null,
      steps: [],
      events: [
        { ...event, seq: 1, fromStatus: null },
        { ...event, seq: 2, fromStatus: 'PENDING' },
      ],
    };
    await expect(useCase.detail(viewer, 'op_retry')).resolves.toMatchObject({
      status: 'PENDING',
      eventSeq: 2,
      terminal: false,
    });
  });

  it('uses the last returned row, with its full timestamp precision, as the next cursor', async () => {
    reader.rows = ['op_first', 'op_second'].map((operationId) => ({
      operationId,
      kind: 'THB_MINT',
      status: 'PENDING',
      eventSeq: 1,
      createdAt,
    }));

    await expect(useCase.list(viewer, { limit: 1 })).resolves.toEqual({
      items: [reader.rows[0]],
      nextCursor: { createdAt, operationId: 'op_first' },
    });
  });
});
