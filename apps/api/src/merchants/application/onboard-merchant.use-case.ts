import { randomUUID } from 'node:crypto';
import {
  anonScopeForEmail,
  canonicalJson,
  normalizeEmail,
  sha256Hex,
} from '../domain/merchant';
import { MissingIdempotencyKeyException } from './exceptions/merchant.exceptions';
import {
  MerchantRepositoryPort,
  OnboardMerchantWrite,
} from './ports/merchant-repository.port';
import { PasswordHasherPort } from './ports/password-hasher.port';
import { WalletProvisionerPort } from './ports/wallet-provisioner.port';
import {
  OnboardMerchantCommand,
  OnboardMerchantOutcome,
} from './dto/onboard-merchant-command.dto';

// `idempotency_key.expires_at` has no DB default (migration 0002 dropped it) — this project's
// fixture convention (apps/api/test/sql/feat01_acceptance.sql) is 72 hours.
const IDEMPOTENCY_TTL_MS = 72 * 60 * 60 * 1000;

function recordId(prefix: string): string {
  return `${prefix}_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
}

/**
 * Plain class, no Nest/TypeORM — orchestrates the FEAT-01 "ADMIT" step
 * (sequence steps 1–21 in merchants/IMPLEMENTATION_PLAN.md Phase 1). The
 * PROVISION worker steps (22–41, on-chain) are Phase 2 and out of scope
 * here.
 */
export class OnboardMerchantUseCase {
  constructor(
    private readonly repository: MerchantRepositoryPort,
    private readonly wallets: WalletProvisionerPort,
    private readonly hasher: PasswordHasherPort,
  ) {}

  async execute(
    command: OnboardMerchantCommand,
  ): Promise<OnboardMerchantOutcome> {
    if (!command.idempotencyKey) {
      throw new MissingIdempotencyKeyException();
    }

    const emailNormalized = normalizeEmail(command.admin.email);
    const scope = anonScopeForEmail(emailNormalized);
    // Fingerprint covers the request body only, not the Idempotency-Key header itself.
    const fingerprint = sha256Hex(
      canonicalJson({ name: command.name, admin: command.admin }),
    );

    const [passwordHash, wallet] = await Promise.all([
      this.hasher.hash(command.admin.password),
      this.wallets.createWallet(scope),
    ]);

    const merchantId = recordId('mch');
    const adminId = recordId('adm');
    const operationId = recordId('op');
    const createdAt = new Date();

    const body: Record<string, unknown> = {
      merchantId,
      name: command.name,
      status: 'PENDING',
      createdAt: createdAt.toISOString(),
      admin: { adminId, email: command.admin.email },
      wallet: { address: wallet.address },
      provisioning: { operationId, status: 'PENDING' },
    };

    const write: OnboardMerchantWrite = {
      scope,
      idempotencyKey: command.idempotencyKey,
      fingerprint,
      idempotencyExpiresAt: new Date(Date.now() + IDEMPOTENCY_TTL_MS),
      merchantId,
      merchantName: command.name,
      createdAt,
      adminId,
      adminEmail: command.admin.email,
      adminEmailNormalized: emailNormalized,
      adminPasswordHash: passwordHash,
      adminDisplayName: command.admin.displayName,
      walletId: recordId('wal'),
      walletAddress: wallet.address,
      walletKeyRef: wallet.keyRef,
      operationId,
      outboxId: recordId('obx'),
      responseStatus: 201,
      responseBody: body,
    };

    const result = await this.repository.onboard(write);
    return { httpStatus: result.responseStatus, body: result.responseBody };
  }
}
