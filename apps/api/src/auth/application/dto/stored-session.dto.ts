import { SubjectKind } from '../../domain/subject';

/**
 * The subset of an `auth_session` row the application layer needs.
 * Returned by AuthSessionStorePort, never a TypeORM entity directly, keeping
 * `application/` free of TypeORM per this project's layering.
 */
export interface StoredSession {
  readonly id: string;
  readonly subjectKind: SubjectKind;
  readonly merchantAdminId: string | null;
  readonly customerId: string | null;
  readonly platformAdminId: string | null;
  readonly familyId: string;
  readonly createdAt: Date;
  readonly expiresAt: Date;
  readonly usedAt: Date | null;
  readonly revokedAt: Date | null;
}
