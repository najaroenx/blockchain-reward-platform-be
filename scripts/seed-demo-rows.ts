import { createHash } from 'node:crypto';
import type { EntityManager } from 'typeorm';
import { Argon2PasswordHasher } from '../apps/api/src/auth/infrastructure/hashing/argon2-password-hasher';
import accounts = require('../tests/fixtures/accounts.json');

const createdAt = new Date('2026-01-01T00:00:00Z');
const otpExpiresAt = new Date('2026-01-01T00:05:00Z');
const otpPepperRef = 'kms://reward-seed/mock-otp-pepper';

async function seedMerchant(
  manager: EntityManager,
  merchant: (typeof accounts.merchants)[number],
  hasher: Argon2PasswordHasher,
): Promise<void> {
  await manager.query(
    'INSERT INTO merchant (id, name, created_at) VALUES ($1, $2, $3)',
    [merchant.id, merchant.name, createdAt],
  );
  await manager.query(
    `INSERT INTO merchant_admin
       (id, merchant_id, email, email_normalized, password_hash, display_name, created_at)
     VALUES ($1, $2, $3, lower(trim($3)), $4, $5, $6)`,
    [
      merchant.admin.id,
      merchant.id,
      merchant.admin.email,
      await hasher.hash(merchant.admin.password),
      merchant.name,
      createdAt,
    ],
  );

  const { wallet } = merchant;
  if (!wallet) {
    return;
  }

  await manager.query(
    `INSERT INTO wallet
       (id, address, key_ref, owner_kind, owner_id, status, live_at, created_at)
     VALUES ($1, $2, $3, 'MERCHANT', $4, 'LIVE', $5, $5)`,
    [wallet.id, wallet.address, wallet.keyRef, merchant.id, createdAt],
  );
  await manager.query(
    `INSERT INTO signer (address, key_ref, enabled, updated_at)
     VALUES ($1, $2, false, $3)`,
    [wallet.address, wallet.keyRef, createdAt],
  );

  await manager.query(
    `INSERT INTO operation (id, actor_scope, kind, subject_id, payload, created_at)
     VALUES ($1, $2, 'MERCHANT_PROVISION', $3, $4, $5)`,
    [
      wallet.provisionOperationId,
      `merchant:${merchant.id}`,
      merchant.id,
      { fixture: true },
      createdAt,
    ],
  );
  for (const [index, name] of [
    'whitelistMerchant',
    'setApprovalForAll',
  ].entries()) {
    const stepId = `${wallet.provisionOperationId}:${index + 1}`;
    const txHash = createHash('sha256')
      .update(`seed-only:${stepId}`)
      .digest('hex');
    await manager.query(
      `INSERT INTO operation_step
         (id, operation_id, step_index, name, raw_tx, tx_hash, status,
          submitted_at, confirmed_at, finalized_at)
       VALUES ($1, $2, $3, $4, decode('00', 'hex'), $5, 'FINALIZED', $6, $6, $6)`,
      [
        stepId,
        wallet.provisionOperationId,
        index + 1,
        name,
        `0x${txHash}`,
        createdAt,
      ],
    );
  }
  for (const status of ['SUBMITTED', 'CONFIRMED']) {
    await manager.query('UPDATE operation SET status = $2 WHERE id = $1', [
      wallet.provisionOperationId,
      status,
    ]);
  }
  await manager.query(
    `UPDATE operation SET status = 'FINALIZED', finalized_at = $2 WHERE id = $1`,
    [wallet.provisionOperationId, createdAt],
  );
  await manager.query(
    `UPDATE merchant SET status = 'ACTIVE', activated_at = $2 WHERE id = $1`,
    [merchant.id, createdAt],
  );
}

async function seedCustomer(
  manager: EntityManager,
  customer: (typeof accounts.customers)[number],
): Promise<void> {
  const codeHash = createHash('sha256')
    .update(`seed-only:${customer.challengeId}`)
    .digest('hex');
  const phoneHash = createHash('sha256').update(customer.phone).digest();

  await manager.query(
    `INSERT INTO otp_challenge
       (id, phone_e164, code_hash, pepper_ref, status, created_at, expires_at, verified_at)
     VALUES ($1, $2, $3, $4, 'VERIFIED', $5, $6, $5)`,
    [
      customer.challengeId,
      customer.phone,
      `0x${codeHash}`,
      otpPepperRef,
      createdAt,
      otpExpiresAt,
    ],
  );
  await manager.query(
    `INSERT INTO customer
       (id, phone_e164, tel_hash, verified_challenge_id, phone_verified_at, created_at)
     VALUES ($1, $2, $3, $4, $5, $5)`,
    [customer.id, customer.phone, phoneHash, customer.challengeId, createdAt],
  );
  await manager.query(
    `UPDATE otp_challenge SET status = 'CONSUMED', consumed_at = $2 WHERE id = $1`,
    [customer.challengeId, createdAt],
  );
}

async function seedPointType(manager: EntityManager): Promise<void> {
  const point = accounts.pointType;
  const payload = {
    pointTypeId: point.id,
    merchantId: point.merchantId,
    name: point.name,
    symbol: point.symbol,
  };
  await manager.query(
    `INSERT INTO point_type
       (id, merchant_id, name, name_normalized, symbol, business_model, lot_policy, created_at)
     VALUES ($1, $2, $3, lower(trim($3)), $4, 2, 'FEFO_ONLY', $5)`,
    [point.id, point.merchantId, point.name, point.symbol, createdAt],
  );
  await manager.query(
    `INSERT INTO operation (id, actor_scope, kind, subject_id, payload, created_at)
     VALUES ($1, $2, 'POINT_TYPE_CREATE', $3, $4, $5)`,
    [
      point.operationId,
      `merchant:${point.merchantId}`,
      point.id,
      payload,
      createdAt,
    ],
  );
  await manager.query(
    `INSERT INTO outbox (id, operation_id, topic, payload, created_at)
     VALUES ($1, $2, 'point-type.create.v1', $3, $4)`,
    [point.outboxId, point.operationId, payload, createdAt],
  );
}

export async function seedDemoRows(manager: EntityManager): Promise<boolean> {
  const existing = await manager.query<{ id: string }[]>(
    'SELECT id FROM outbox WHERE id = $1',
    [accounts.pointType.outboxId],
  );
  if (existing.length > 0) {
    return false;
  }

  const hasher = new Argon2PasswordHasher();
  for (const merchant of accounts.merchants) {
    await seedMerchant(manager, merchant, hasher);
  }
  for (const customer of accounts.customers) {
    await seedCustomer(manager, customer);
  }
  await seedPointType(manager);

  const coupon = accounts.couponDraft;
  await manager.query(
    `INSERT INTO coupon_type
       (id, merchant_id, name, name_normalized, starts_at, expires_at, face_value, total_supply, created_at)
     VALUES ($1, $2, $3, lower(trim($3)), $4, $5, $6, $7, $8)`,
    [
      coupon.id,
      coupon.merchantId,
      coupon.name,
      new Date(coupon.startDate * 1000),
      new Date(coupon.expireDate * 1000),
      coupon.faceValue,
      coupon.totalSupply,
      createdAt,
    ],
  );
  return true;
}
