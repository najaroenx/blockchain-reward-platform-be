import { Injectable } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { ActorKind } from '../../common/domain/enums';
import {
  InvalidAdminSessionException,
  MerchantRequiredException,
  RoleForbiddenException,
} from '../application/exceptions/auth.exceptions';
import { VerifiedToken } from '../application/ports/token-verifier.port';

type AdminScope =
  | { allMerchants: true }
  | { allMerchants: false; merchantId: string };

@Injectable()
export class AdminSessionAuthorizer {
  async requireLiveSession(
    db: EntityManager,
    identity: VerifiedToken,
  ): Promise<void> {
    const { subject, sessionId } = identity;
    if (subject.kind === ActorKind.PLATFORM_ADMIN) {
      await this.requirePlatformAdmin(db, identity);
      return;
    }
    if (subject.kind === ActorKind.MERCHANT_ADMIN) {
      await this.loadLiveMerchantAdmin(db, identity);
      return;
    }
    if (subject.kind === ActorKind.CUSTOMER) {
      const [customer] = await db.query<{ id: string }[]>(
        `SELECT c.id FROM customer c
           JOIN auth_session s ON s.customer_id = c.id
          WHERE c.id = $1 AND s.id = $2 AND s.subject_kind = 'CUSTOMER'
            AND c.disabled_at IS NULL AND c.status NOT IN ('SUSPENDED', 'CLOSED')
            AND s.revoked_at IS NULL AND s.expires_at > clock_timestamp()
          FOR SHARE OF c, s`,
        [subject.id, sessionId],
      );
      if (!customer) throw new InvalidAdminSessionException();
      return;
    }
    throw new InvalidAdminSessionException();
  }

  async requirePlatformAdmin(
    db: EntityManager,
    { subject, sessionId }: VerifiedToken,
  ): Promise<void> {
    if (subject.kind !== ActorKind.PLATFORM_ADMIN)
      throw new RoleForbiddenException();
    const [admin] = await db.query<{ id: string }[]>(
      `SELECT a.id FROM platform_admin a
         JOIN auth_session s ON s.platform_admin_id = a.id
        WHERE a.id = $1 AND s.id = $2 AND s.subject_kind = 'PLATFORM_ADMIN'
          AND a.disabled_at IS NULL AND s.revoked_at IS NULL
          AND s.expires_at > clock_timestamp()
        FOR SHARE OF a, s`,
      [subject.id, sessionId],
    );
    if (!admin) throw new InvalidAdminSessionException();
  }

  async merchantScope(
    db: EntityManager,
    identity: VerifiedToken,
  ): Promise<AdminScope> {
    if (identity.subject.kind === ActorKind.PLATFORM_ADMIN) {
      await this.requirePlatformAdmin(db, identity);
      return { allMerchants: true };
    }
    if (identity.subject.kind !== ActorKind.MERCHANT_ADMIN)
      throw new RoleForbiddenException();
    const admin = await this.loadLiveMerchantAdmin(db, identity);
    if (admin.merchant_id === null) {
      throw new MerchantRequiredException();
    }
    return { allMerchants: false, merchantId: admin.merchant_id };
  }

  private async loadLiveMerchantAdmin(
    db: EntityManager,
    { subject, sessionId }: VerifiedToken,
  ): Promise<{ merchant_id: string | null }> {
    const [admin] = await db.query<{ merchant_id: string | null }[]>(
      `SELECT a.merchant_id FROM merchant_admin a
         JOIN auth_session s ON s.merchant_admin_id = a.id
        WHERE a.id = $1 AND s.id = $2 AND s.subject_kind = 'MERCHANT_ADMIN'
          AND a.disabled_at IS NULL AND s.revoked_at IS NULL
          AND s.expires_at > clock_timestamp()
        FOR SHARE OF a, s`,
      [subject.id, sessionId],
    );
    if (!admin) throw new InvalidAdminSessionException();
    const tokenMerchantId =
      subject.kind === ActorKind.MERCHANT_ADMIN
        ? subject.merchantId ?? null
        : null;
    if (tokenMerchantId !== null && admin.merchant_id !== tokenMerchantId) {
      throw new InvalidAdminSessionException();
    }
    return admin;
  }
}
