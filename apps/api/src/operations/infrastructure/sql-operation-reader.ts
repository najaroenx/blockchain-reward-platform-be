import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { anonScopeForEmail } from '../../idempotency/idempotency-scope';
import {
  OperationHistoryUnavailable,
  OperationSessionInvalid,
} from '../application/operation-read.exceptions';
import {
  OperationQuery,
  OperationReader,
  OperationViewer,
} from '../application/ports/operation-reader.port';
import {
  OperationEvent,
  OperationRecord,
  OperationStep,
  OperationSummary,
} from '../domain/operation-history';

type OwnerScope = [
  scope: string | null,
  signupScope: string | null,
  merchantId: string | null,
  adminScope: string | null,
];

interface ActiveIdentity {
  readonly merchantId: string | null;
  readonly email: string | null;
}

type OperationRow = Omit<
  OperationRecord,
  'events' | 'steps' | 'finalizedAt'
> & {
  finalizedAt: Date | null;
};
type EventRow = Omit<OperationEvent, 'createdAt'> & { createdAt: Date };
type StepRow = Omit<OperationStep, 'nonce'> & { nonce: string | null };

const ownedByViewer = `(
  o.actor_scope = $1 OR
  (o.actor_scope = $2 AND o.subject_id = $3 AND o.kind = 'MERCHANT_PROVISION') OR
  (o.actor_scope = $4 AND o.kind = 'MERCHANT_PROVISION')
)`;

const operationCreatedAt = `to_char(o.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

@Injectable()
export class SqlOperationReader extends OperationReader {
  constructor(private readonly database: DataSource) {
    super();
  }

  find(
    viewer: OperationViewer,
    operationId: string,
  ): Promise<OperationRecord | null> {
    return this.readAs(viewer, async (db, scope) => {
      const [operation]: OperationRow[] = await db.query(
        `SELECT o.id AS "operationId", o.kind, o.status, ${operationCreatedAt} AS "createdAt",
                o.finalized_at AS "finalizedAt", o.error_note AS "errorNote"
         FROM operation o
         WHERE ${ownedByViewer} AND o.id = $5`,
        [...scope, operationId],
      );
      if (!operation) return null;

      const events: EventRow[] = await db.query(
        `SELECT seq, from_status AS "fromStatus", to_status AS "toStatus",
                actor, tx_hash AS "txHash", created_at AS "createdAt"
         FROM operation_event
         WHERE operation_id = $1 ORDER BY seq`,
        [operationId],
      );

      const steps: StepRow[] = await db.query(
        `SELECT step_index AS index, name, status,
                CASE WHEN status <> 'PENDING' THEN tx_hash END AS "txHash",
                CASE WHEN status <> 'PENDING' THEN nonce END AS nonce
         FROM operation_step
         WHERE operation_id = $1 ORDER BY step_index`,
        [operationId],
      );

      return {
        ...operation,
        finalizedAt: operation.finalizedAt?.toISOString() ?? null,
        events: events.map((event) => ({
          ...event,
          createdAt: event.createdAt.toISOString(),
        })),
        steps: steps.map((step) => ({
          ...step,
          nonce:
            step.nonce === null || !Number.isSafeInteger(Number(step.nonce))
              ? null
              : Number(step.nonce),
        })),
      };
    });
  }

  list(
    viewer: OperationViewer,
    { status, kind, cursor, limit }: OperationQuery,
  ): Promise<readonly OperationSummary[]> {
    return this.readAs(viewer, (db, scope) =>
      db.query(
        `SELECT o.id AS "operationId", o.kind, latest.to_status AS status,
                latest.seq AS "eventSeq", ${operationCreatedAt} AS "createdAt"
         FROM operation o
         JOIN LATERAL (
           SELECT seq, to_status FROM operation_event
           WHERE operation_id = o.id ORDER BY seq DESC LIMIT 1
         ) latest ON true
         WHERE ${ownedByViewer}
           AND ($5::text IS NULL OR latest.to_status = $5)
           AND ($6::text IS NULL OR o.kind = $6)
           AND ($7::timestamptz IS NULL OR (o.created_at, o.id) < ($7::timestamptz, $8::text))
         ORDER BY o.created_at DESC, o.id DESC LIMIT $9`,
        [
          ...scope,
          status ?? null,
          kind ?? null,
          cursor?.createdAt ?? null,
          cursor?.operationId ?? null,
          limit,
        ],
      ),
    );
  }

  private async readAs<T>(
    viewer: OperationViewer,
    read: (db: EntityManager, scope: OwnerScope) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.database.transaction('REPEATABLE READ', async (db) => {
        const [identity]: ActiveIdentity[] = await db.query(
          `SELECT a.merchant_id AS "merchantId", a.email_normalized AS email
           FROM auth_session s
           LEFT JOIN merchant_admin a ON a.id = s.merchant_admin_id
           LEFT JOIN customer c ON c.id = s.customer_id
           WHERE s.id = $1 AND s.subject_kind = $2
             AND s.revoked_at IS NULL AND s.expires_at > now()
             AND ((s.subject_kind = 'MERCHANT_ADMIN' AND a.id = $3 AND a.disabled_at IS NULL)
               OR (s.subject_kind = 'CUSTOMER' AND c.id = $3 AND c.disabled_at IS NULL))`,
          [viewer.sessionId, viewer.subjectKind, viewer.subjectId],
        );
        if (!identity) throw new OperationSessionInvalid();

        const scope: OwnerScope =
          viewer.subjectKind === 'MERCHANT_ADMIN'
            ? [
                identity.merchantId !== null
                  ? 'merchant:' + identity.merchantId
                  : null,
                identity.merchantId !== null && identity.email !== null
                  ? anonScopeForEmail(identity.email)
                  : null,
                identity.merchantId,
                'merchant_admin:' + viewer.subjectId,
              ]
            : ['customer:' + viewer.subjectId, null, null, null];
        return read(db, scope);
      });
    } catch (error) {
      if (error instanceof OperationSessionInvalid) throw error;
      throw new OperationHistoryUnavailable(error);
    }
  }
}
