import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { AuthEventEntity, AuthSessionEntity } from '@app/database';
import { EntityManager, IsNull, MoreThan, Repository } from 'typeorm';
import { StoredSession } from '../application/dto/stored-session.dto';
import {
  AuthSessionStorePort,
  CreateSessionInput,
  RotateSessionInput,
} from '../application/ports/auth-session-store.port';

import { HashPrefix, recordId, sha256Hex } from '../../common/hash.util';
import { toStoredSession } from './mappers/stored-session.mapper';

// Revoke reasons that end a session map 1:1 to an audit-event kind. ROTATED has no event of its
// own — the child row's own LOGIN_OK/REFRESH event already records the rotation.
const EVENT_KIND_FOR_REVOKE: Record<string, string> = {
  LOGOUT: 'LOGOUT',
  REUSE_DETECTED: 'REUSE_DETECTED',
  ADMIN_REVOKED: 'ADMIN_REVOKED',
  PASSWORD_CHANGED: 'PASSWORD_CHANGED',
};

@Injectable()
export class SqlAuthSessionStore implements AuthSessionStorePort {
  constructor(
    @InjectRepository(AuthSessionEntity)
    private readonly sessions: Repository<AuthSessionEntity>,
    @InjectRepository(AuthEventEntity)
    private readonly events: Repository<AuthEventEntity>,
  ) {}

  async create(
    input: CreateSessionInput,
    manager: EntityManager,
    kind: 'PLATFORM_ADMIN' | 'MERCHANT_ADMIN' = 'MERCHANT_ADMIN',
  ): Promise<void> {
    await manager.withRepository(this.sessions).insert({
      id: input.sessionId,
      subjectKind: kind,
      merchantAdminId: kind === 'MERCHANT_ADMIN' ? input.adminId : null,
      platformAdminId: kind === 'PLATFORM_ADMIN' ? input.adminId : null,
      customerId: null,
      familyId: input.familyId,
      refreshTokenHash: sha256Hex(input.refreshToken),
      parentId: null,
      userAgentHash: input.userAgentHash,
      ipHash: input.ipHash,
      expiresAt: input.expiresAt,
      usedAt: null,
      revokedAt: null,
      revokedReason: null,
    });
    await this.recordEvent(
      'LOGIN_OK',
      kind,
      input.adminId,
      input.sessionId,
      input.ipHash,
      manager.withRepository(this.events),
    );
  }

  async findByToken(refreshToken: string): Promise<StoredSession | null> {
    const row = await this.sessions.findOneBy({
      refreshTokenHash: sha256Hex(refreshToken),
    });
    return row ? toStoredSession(row) : null;
  }

  async rotate(
    current: StoredSession,
    input: RotateSessionInput,
  ): Promise<void> {
    const parent = await this.sessions.findOneBy({ id: current.id });
    if (!parent) {
      throw new Error(`auth_session ${current.id} not found during rotate`);
    }
    const now = new Date();
    parent.usedAt = now;
    parent.revokedAt = now;
    parent.revokedReason = 'ROTATED';
    await this.sessions.save(parent);

    // uq_session_parent (migration 1732600000002) is what actually rejects a second
    // rotation of the same parent — this INSERT is where that would surface, not a
    // pre-check here.
    await this.sessions.insert({
      id: input.nextSessionId,
      subjectKind: parent.subjectKind,
      merchantAdminId: parent.merchantAdminId,
      customerId: parent.customerId,
      familyId: parent.familyId,
      refreshTokenHash: sha256Hex(input.refreshToken),
      parentId: parent.id,
      userAgentHash: parent.userAgentHash,
      ipHash: input.ipHash,
      expiresAt: input.expiresAt,
      usedAt: null,
      revokedAt: null,
      revokedReason: null,
    });

    await this.recordEvent(
      'REFRESH',
      parent.subjectKind,
      parent.merchantAdminId ?? parent.customerId,
      input.nextSessionId,
      input.ipHash,
    );
  }

  async revokeFamily(familyId: string, reason: string): Promise<number> {
    const rows = await this.sessions.find({
      where: { familyId, revokedAt: IsNull() },
    });
    const now = new Date();
    for (const row of rows) {
      row.revokedAt = now;
      row.revokedReason = reason;
    }
    if (rows.length > 0) {
      await this.sessions.save(rows);
      const first = rows[0];
      await this.recordRevokeEvent(
        reason,
        first.subjectKind,
        first.platformAdminId ?? first.merchantAdminId ?? first.customerId,
      );
    }
    return rows.length;
  }

  async revoke(sessionId: string, reason: string): Promise<void> {
    const row = await this.sessions.findOneBy({ id: sessionId });
    if (!row || row.revokedAt !== null) return;
    row.revokedAt = new Date();
    row.revokedReason = reason;
    await this.sessions.save(row);
    await this.recordRevokeEvent(
      reason,
      row.subjectKind,
      row.platformAdminId ?? row.merchantAdminId ?? row.customerId,
    );
  }

  async revokeAllForAdmin(
    adminId: string,
    reason: string,
    platform = false,
  ): Promise<number> {
    const rows = await this.sessions.find({
      where: {
        ...(platform
          ? { platformAdminId: adminId }
          : { merchantAdminId: adminId }),
        revokedAt: IsNull(),
      },
    });
    const now = new Date();
    for (const row of rows) {
      row.revokedAt = now;
      row.revokedReason = reason;
    }
    if (rows.length > 0) {
      await this.sessions.save(rows);
      await this.recordRevokeEvent(
        reason,
        platform ? 'PLATFORM_ADMIN' : 'MERCHANT_ADMIN',
        adminId,
      );
    }
    return rows.length;
  }

  async listLiveForAdmin(
    adminId: string,
    platform = false,
  ): Promise<readonly StoredSession[]> {
    const rows = await this.sessions.find({
      where: {
        ...(platform
          ? { platformAdminId: adminId }
          : { merchantAdminId: adminId }),
        revokedAt: IsNull(),
        expiresAt: MoreThan(new Date()),
      },
    });
    return rows.map(toStoredSession);
  }

  private async recordRevokeEvent(
    reason: string,
    subjectKind: string | null,
    subjectId: string | null,
  ): Promise<void> {
    const kind = EVENT_KIND_FOR_REVOKE[reason];
    if (kind) {
      await this.recordEvent(kind, subjectKind, subjectId, null, null);
    }
  }

  private async recordEvent(
    kind: string,
    subjectKind: string | null,
    subjectId: string | null,
    sessionId: string | null,
    ipHash: Buffer | null,
    events = this.events,
  ): Promise<void> {
    await events.insert({
      id: recordId(HashPrefix.AUTH_EVENT),
      subjectKind,
      subjectId,
      kind,
      sessionId,
      ipHash,
      eventMetadata: {},
    });
  }
}
