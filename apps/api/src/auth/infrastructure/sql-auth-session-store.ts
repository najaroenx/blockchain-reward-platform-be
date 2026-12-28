import { Injectable, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { AuthEventEntity, AuthSessionEntity } from '@app/database';
import { EntityManager, IsNull, MoreThan, Repository } from 'typeorm';
import { StoredSession } from '../application/dto/stored-session.dto';
import {
  AuthSessionStorePort,
  CreateSessionInput,
  RevokeAllOptions,
  RotateOrRejectInput,
  RotateSessionInput,
  RotateSessionOutcome,
} from '../application/ports/auth-session-store.port';
import { VerifiedToken } from '../application/ports/token-verifier.port';

import { HashPrefix, recordId, sha256Hex } from '../../common/hash.util';
import { AdminSessionAuthorizer } from './admin-session-authorizer';
import { toStoredSession } from './mappers/stored-session.mapper';

interface LockedSessionRow {
  id: string;
  subject_kind: string;
  merchant_admin_id: string | null;
  customer_id: string | null;
  platform_admin_id: string | null;
  family_id: string;
  user_agent_hash: Buffer | null;
  used_at: Date | null;
  revoked_at: Date | null;
  is_expired: boolean;
}

interface LockedMerchantAdminRow {
  id: string;
  merchant_id: string | null;
  disabled_at: Date | null;
}

// ROTATED has no separate revoke event because the child row's REFRESH event records rotation.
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
    @Optional()
    private readonly authorizer: AdminSessionAuthorizer = new AdminSessionAuthorizer(),
  ) {}

  async requireLiveSession(identity: VerifiedToken): Promise<void> {
    await this.authorizer.requireLiveSession(this.sessions.manager, identity);
  }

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

  // Returns an outcome union rather than throwing so revocation writes commit before HTTP errors are raised.
  async rotateOrReject(
    input: RotateOrRejectInput,
  ): Promise<RotateSessionOutcome> {
    return this.sessions.manager.transaction(
      'READ COMMITTED',
      async (manager): Promise<RotateSessionOutcome> => {
        const [row] = await manager.query<LockedSessionRow[]>(
          `SELECT id,
                  subject_kind,
                  merchant_admin_id,
                  customer_id,
                  platform_admin_id,
                  family_id,
                  user_agent_hash,
                  used_at,
                  revoked_at,
                  (expires_at <= clock_timestamp()) AS is_expired
             FROM auth_session
            WHERE id = $1
              FOR UPDATE`,
          [input.sessionId],
        );
        if (!row) {
          return { outcome: 'revoked' };
        }

        if (row.used_at !== null) {
          const [{ count: revokedCount }] = await manager.query<
            Array<{ count: number }>
          >(
            `WITH target AS (
               SELECT id
                 FROM auth_session
                WHERE family_id = $1
                  AND revoked_at IS NULL
                ORDER BY id
                  FOR UPDATE
             ),
             updated AS (
               UPDATE auth_session s
                  SET revoked_at = now(),
                      revoked_reason = 'REUSE_DETECTED'
                 FROM target
                WHERE s.id = target.id
               RETURNING s.id
             )
             SELECT count(*)::int AS count FROM updated`,
            [row.family_id],
          );
          await this.recordEvent(
            'REUSE_DETECTED',
            row.subject_kind,
            row.merchant_admin_id ?? row.customer_id ?? row.platform_admin_id,
            row.id,
            input.ipHash,
            manager.withRepository(this.events),
            { familyId: row.family_id },
          );
          return {
            outcome: 'compromised',
            familyId: row.family_id,
            revokedCount,
          };
        }

        if (row.revoked_at !== null) {
          return { outcome: 'revoked' };
        }

        if (row.is_expired) {
          return { outcome: 'expired' };
        }

        if (!row.merchant_admin_id) {
          return { outcome: 'revoked' };
        }

        const [owner] = await manager.query<LockedMerchantAdminRow[]>(
          `SELECT id, merchant_id, disabled_at
             FROM merchant_admin
            WHERE id = $1
              FOR SHARE`,
          [row.merchant_admin_id],
        );
        if (!owner || owner.disabled_at !== null) {
          const [{ count: revokedCount }] = await manager.query<
            Array<{ count: number }>
          >(
            `WITH target AS (
               SELECT id
                 FROM auth_session
                WHERE merchant_admin_id = $1
                  AND revoked_at IS NULL
                ORDER BY id
                  FOR UPDATE
             ),
             updated AS (
               UPDATE auth_session s
                  SET revoked_at = now(),
                      revoked_reason = 'ADMIN_REVOKED'
                 FROM target
                WHERE s.id = target.id
               RETURNING s.id
             )
             SELECT count(*)::int AS count FROM updated`,
            [row.merchant_admin_id],
          );
          if (revokedCount > 0) {
            await this.recordEvent(
              'ADMIN_REVOKED',
              row.subject_kind,
              row.merchant_admin_id,
              row.id,
              input.ipHash,
              manager.withRepository(this.events),
            );
          }
          return { outcome: 'revoked' };
        }

        await manager.query(
          `WITH updated AS (
             UPDATE auth_session
                SET used_at = now(),
                    revoked_at = now(),
                    revoked_reason = 'ROTATED'
              WHERE id = $1
             RETURNING id
           )
           SELECT id FROM updated`,
          [row.id],
        );

        await manager.withRepository(this.sessions).insert({
          id: input.nextSessionId,
          subjectKind: row.subject_kind,
          merchantAdminId: row.merchant_admin_id,
          customerId: row.customer_id,
          platformAdminId: row.platform_admin_id,
          familyId: row.family_id,
          refreshTokenHash: sha256Hex(input.nextRefreshToken),
          parentId: row.id,
          userAgentHash: row.user_agent_hash,
          ipHash: input.ipHash,
          expiresAt: input.expiresAt,
          usedAt: null,
          revokedAt: null,
          revokedReason: null,
        });

        await this.recordEvent(
          'REFRESH',
          row.subject_kind,
          row.merchant_admin_id,
          input.nextSessionId,
          input.ipHash,
          manager.withRepository(this.events),
        );

        return { outcome: 'rotated', merchantId: owner.merchant_id ?? null };
      },
    );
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

    // uq_session_parent (migration 1732600000002) rejects a second child row for the same parent.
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

  async revokeFamily(
    familyId: string,
    reason: string,
    options?: {
      readonly sessionId?: string | null;
      readonly ipHash?: Buffer | null;
    },
  ): Promise<number> {
    return this.sessions.manager.transaction(
      'READ COMMITTED',
      async (manager) => {
        const rows = await manager.query<
          Array<{
            id: string;
            subject_kind: string;
            merchant_admin_id: string | null;
            customer_id: string | null;
            platform_admin_id: string | null;
          }>
        >(
          `WITH target AS (
             SELECT id
               FROM auth_session
              WHERE family_id = $1
                AND revoked_at IS NULL
              ORDER BY id
                FOR UPDATE
           ),
           updated AS (
             UPDATE auth_session s
                SET revoked_at = now(),
                    revoked_reason = $2
               FROM target
              WHERE s.id = target.id
             RETURNING s.id, s.subject_kind, s.merchant_admin_id, s.customer_id, s.platform_admin_id
           )
           SELECT id, subject_kind, merchant_admin_id, customer_id, platform_admin_id
             FROM updated`,
          [familyId, reason],
        );
        if (rows.length > 0) {
          const first = rows[0];
          await this.recordRevokeEvent(
            reason,
            first.subject_kind,
            first.platform_admin_id ??
              first.merchant_admin_id ??
              first.customer_id,
            options?.sessionId ?? null,
            options?.ipHash ?? null,
            manager.withRepository(this.events),
            reason === 'REUSE_DETECTED' ? { familyId } : {},
          );
        }
        return rows.length;
      },
    );
  }

  async revoke(
    sessionId: string,
    reason: string,
    ipHash: Buffer | null = null,
  ): Promise<void> {
    await this.sessions.manager.transaction(
      'READ COMMITTED',
      async (manager) => {
        const rows = await manager.query<
          Array<{
            id: string;
            subject_kind: string;
            merchant_admin_id: string | null;
            customer_id: string | null;
            platform_admin_id: string | null;
          }>
        >(
          `WITH target AS (
             SELECT id
               FROM auth_session
              WHERE id = $1
                AND revoked_at IS NULL
                FOR UPDATE
           ),
           updated AS (
             UPDATE auth_session s
                SET revoked_at = now(),
                    revoked_reason = $2
               FROM target
              WHERE s.id = target.id
             RETURNING s.id, s.subject_kind, s.merchant_admin_id, s.customer_id, s.platform_admin_id
           )
           SELECT id, subject_kind, merchant_admin_id, customer_id, platform_admin_id
             FROM updated`,
          [sessionId, reason],
        );
        const row = rows[0];
        if (!row) return;
        await this.recordRevokeEvent(
          reason,
          row.subject_kind,
          row.platform_admin_id ?? row.merchant_admin_id ?? row.customer_id,
          row.id,
          ipHash,
          manager.withRepository(this.events),
        );
      },
    );
  }

  async revokeAllForAdmin(
    adminId: string,
    reason: string,
    platform = false,
    options?: RevokeAllOptions,
  ): Promise<number> {
    return this.sessions.manager.transaction(
      'READ COMMITTED',
      async (manager) => {
        const ownerColumn = platform
          ? 'platform_admin_id'
          : 'merchant_admin_id';
        const [{ count }] = await manager.query<Array<{ count: number }>>(
          `WITH target AS (
             SELECT id
               FROM auth_session
              WHERE ${ownerColumn} = $1
                AND revoked_at IS NULL
              ORDER BY id
                FOR UPDATE
           ),
           updated AS (
             UPDATE auth_session s
                SET revoked_at = now(),
                    revoked_reason = $2
               FROM target
              WHERE s.id = target.id
             RETURNING s.id
           )
           SELECT count(*)::int AS count FROM updated`,
          [adminId, reason],
        );
        if (count > 0) {
          await this.recordRevokeEvent(
            reason,
            platform ? 'PLATFORM_ADMIN' : 'MERCHANT_ADMIN',
            adminId,
            options?.initiatingSessionId ?? null,
            options?.ipHash ?? null,
            manager.withRepository(this.events),
          );
        }
        return count;
      },
    );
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
    sessionId: string | null = null,
    ipHash: Buffer | null = null,
    events = this.events,
    eventMetadata: Record<string, unknown> = {},
  ): Promise<void> {
    const kind = EVENT_KIND_FOR_REVOKE[reason];
    if (kind) {
      await this.recordEvent(
        kind,
        subjectKind,
        subjectId,
        sessionId,
        ipHash,
        events,
        eventMetadata,
      );
    }
  }

  private async recordEvent(
    kind: string,
    subjectKind: string | null,
    subjectId: string | null,
    sessionId: string | null,
    ipHash: Buffer | null,
    events = this.events,
    eventMetadata: Record<string, unknown> = {},
  ): Promise<void> {
    await events.insert({
      id: recordId(HashPrefix.AUTH_EVENT),
      subjectKind,
      subjectId,
      kind,
      sessionId,
      ipHash,
      eventMetadata,
    });
  }
}
