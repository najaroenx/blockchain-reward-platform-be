import { AuthSessionEntity } from '@app/database';
import { StoredSession } from '../../application/dto/stored-session.dto';
import { SubjectKind } from '../../domain/subject';

export function toStoredSession(row: AuthSessionEntity): StoredSession {
  return {
    id: row.id,
    subjectKind: row.subjectKind as SubjectKind,
    merchantAdminId: row.merchantAdminId,
    customerId: row.customerId,
    platformAdminId: row.platformAdminId,
    familyId: row.familyId,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    usedAt: row.usedAt,
    revokedAt: row.revokedAt,
  };
}
