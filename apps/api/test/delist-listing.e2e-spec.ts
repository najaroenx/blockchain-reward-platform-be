import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import {
  TOKEN_SIGNER,
  TokenSignerPort,
} from '../src/auth/application/ports/token-signer.port';
import { Argon2PasswordHasher } from '../src/auth/infrastructure/hashing/argon2-password-hasher';

const PASSWORD = 'correct-horse-battery-staple';

function sha256Hex(value: string): string {
  return '0x' + createHash('sha256').update(value, 'utf8').digest('hex');
}

function suffix(): string {
  return randomUUID().replaceAll('-', '').slice(0, 10);
}

describe('Delist listing (DELETE /api/v1/listings/:listingId, e2e)', () => {
  let app: INestApplication;
  let db: DataSource;
  let tokenSigner: TokenSignerPort;

  const tag = suffix();
  const sellerA = {
    merchantId: `mch_dla_${tag}`,
    adminId: `adm_dla_${tag}`,
    email: `delist-a-${tag}@shop.co.th`,
    walletAddress: `0x${randomBytes(20).toString('hex')}`,
  };
  const sellerB = {
    merchantId: `mch_dlb_${tag}`,
    adminId: `adm_dlb_${tag}`,
    email: `delist-b-${tag}@shop.co.th`,
    walletAddress: `0x${randomBytes(20).toString('hex')}`,
  };
  const customerId = `cus_dl_${tag}`;
  const customerSessionId = `ses_cus_${tag}`;
  const customerSameRawId = sellerA.merchantId; // Tests FEAT-09 T6 (customer:<merchantId> vs merchant:<merchantId>)
  const customerSameRawSessionId = `ses_cussame_${tag}`;
  const platformAdmin = {
    id: `plat_dl_${tag}`,
    username: `plat_dl_${tag}`,
  };

  const couponTypeId = `ct_dl_${tag}`;
  const couponContractAddress = `0x${randomBytes(20).toString('hex')}`;
  const marketplaceAddress = `0x${randomBytes(20).toString('hex')}`;

  let nextCodeSeq = 1;
  let nextChainListingSeq = 100;

  async function seedActiveOrCustomListing(params: {
    listingId: string;
    sellerKind: 'MERCHANT' | 'CUSTOMER';
    sellerId: string;
    targetStatus: 'PENDING' | 'ACTIVE' | 'SOLD' | 'DELISTED' | 'FAILED';
  }): Promise<void> {
    const codeId = `cc_dl_${tag}_${nextCodeSeq++}`;
    const createOpId = `op_c_${params.listingId}`;
    const chainListingId = String(nextChainListingSeq++);

    await db.transaction(async (em) => {
      await em.query(
        `INSERT INTO coupon_code (id, coupon_type_id, code_hash, code_ref, state, holder_kind, holder_id, held_at)
         VALUES ($1, $2, $3, $4, 'HELD', $5, $6, now())`,
        [
          codeId,
          couponTypeId,
          sha256Hex(`h:${codeId}`),
          sha256Hex(codeId),
          params.sellerKind,
          params.sellerId,
        ],
      );
      await em.query(
        `INSERT INTO listing (id, seller_kind, seller_id, coupon_type_id, unit_price, quantity)
         VALUES ($1, $2, $3, $4, '100000000000000000000', 1)`,
        [params.listingId, params.sellerKind, params.sellerId, couponTypeId],
      );
      await em.query(
        `INSERT INTO listing_item (id, listing_id, coupon_code_id)
         VALUES ($1, $2, $3)`,
        [`${params.listingId}_i1`, params.listingId, codeId],
      );
      await em.query(
        `INSERT INTO operation (id, actor_scope, kind, subject_id, payload)
         VALUES ($1, $2, 'LISTING_CREATE', $3, '{}')`,
        [
          createOpId,
          `${params.sellerKind.toLowerCase()}:${params.sellerId}`,
          params.listingId,
        ],
      );
      await em.query(
        `INSERT INTO outbox (id, operation_id, topic, payload, sent_at)
         VALUES ($1, $2, 'listing.create.v1', '{}', now())`,
        [`obx_${createOpId}`, createOpId],
      );
      await em.query(
        `INSERT INTO reservation (id, operation_id, subject_type, subject_id, amount) VALUES
           ($1, $2, 'COUPON_UNIT', $3, '1'),
           ($4, $2, 'LISTING', $5, '1')`,
        [
          `${createOpId}_rc1`,
          createOpId,
          codeId,
          `${createOpId}_rl`,
          params.listingId,
        ],
      );

      if (params.targetStatus === 'PENDING') {
        // Complete create op as CHAIN_REVERTED so T9 tests status=PENDING rather than uq_listing_inflight
        await em.query(
          `UPDATE operation SET status = 'SUBMITTED' WHERE id = $1`,
          [createOpId],
        );
        await em.query(
          `UPDATE operation SET status = 'CHAIN_REVERTED' WHERE id = $1`,
          [createOpId],
        );
        return;
      }

      if (params.targetStatus === 'FAILED') {
        await em.query(
          `UPDATE operation SET status = 'SUBMITTED' WHERE id = $1`,
          [createOpId],
        );
        await em.query(
          `UPDATE operation SET status = 'CHAIN_REVERTED' WHERE id = $1`,
          [createOpId],
        );
        await em.query(`UPDATE listing SET status = 'FAILED' WHERE id = $1`, [
          params.listingId,
        ]);
        await em.query(
          `UPDATE reservation SET released_at = now() WHERE operation_id = $1`,
          [createOpId],
        );
        return;
      }

      // Transition create op -> FINALIZED and listing -> ACTIVE with listing_chain
      await em.query(
        `UPDATE operation SET status = 'SUBMITTED' WHERE id = $1`,
        [createOpId],
      );
      await em.query(
        `UPDATE operation SET status = 'CONFIRMED' WHERE id = $1`,
        [createOpId],
      );
      await em.query(
        `UPDATE operation SET status = 'FINALIZED', finalized_at = now() WHERE id = $1`,
        [createOpId],
      );
      await em.query(
        `INSERT INTO listing_chain (listing_id, contract_address, chain_listing_id, created_block, created_tx_hash)
         VALUES ($1, $2, $3, 100, $4)`,
        [
          params.listingId,
          marketplaceAddress,
          chainListingId,
          sha256Hex(`tx:${params.listingId}`),
        ],
      );
      await em.query(`UPDATE listing SET status = 'ACTIVE' WHERE id = $1`, [
        params.listingId,
      ]);

      if (
        params.targetStatus === 'SOLD' ||
        params.targetStatus === 'DELISTED'
      ) {
        await em.query(
          `UPDATE listing_chain
              SET closed_block = 105,
                  closed_tx_hash = $2,
                  close_reason = $3
            WHERE listing_id = $1`,
          [
            params.listingId,
            sha256Hex(`close:${params.listingId}`),
            params.targetStatus === 'SOLD' ? 'SOLD' : 'CANCELLED',
          ],
        );
        await em.query(`UPDATE listing SET status = $2 WHERE id = $1`, [
          params.listingId,
          params.targetStatus,
        ]);
        await em.query(
          `UPDATE reservation SET released_at = now() WHERE operation_id = $1`,
          [createOpId],
        );
      }
    });
  }

  beforeAll(async () => {
    const mod = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = mod.createNestApplication({ logger: false });
    await app.init();
    db = app.get(DataSource);
    tokenSigner = app.get<TokenSignerPort>(TOKEN_SIGNER);

    const passwordHash = await new Argon2PasswordHasher().hash(PASSWORD);

    await db.transaction(async (em) => {
      for (const m of [sellerA, sellerB]) {
        await em.query(
          `INSERT INTO merchant (id, name, status, activated_at)
           VALUES ($1, $2, 'ACTIVE', now())`,
          [m.merchantId, `Shop ${m.merchantId}`],
        );
        await em.query(
          `INSERT INTO merchant_admin (id, merchant_id, email, email_normalized, password_hash, display_name)
           VALUES ($1, $2, $3, $3, $4, 'Admin')`,
          [m.adminId, m.merchantId, m.email, passwordHash],
        );
        await em.query(
          `INSERT INTO wallet (id, address, key_ref, owner_kind, owner_id, status, live_at)
           VALUES ($1, $2, $3, 'MERCHANT', $4, 'LIVE', now())`,
          [
            `wal_${m.merchantId}`,
            m.walletAddress,
            `kms://${m.merchantId}`,
            m.merchantId,
          ],
        );
      }

      await em.query(
        `INSERT INTO platform_admin (id, username, password_hash)
         VALUES ($1, $2, $3)`,
        [platformAdmin.id, platformAdmin.username, passwordHash],
      );

      for (const [idx, cid] of [customerId, customerSameRawId].entries()) {
        const otpId = `otp_dl_${tag}_${idx}`;
        const phone = `+6689999000${idx}`;
        await em.query(
          `INSERT INTO otp_challenge (id, phone_e164, code_hash, pepper_ref, status, expires_at, verified_at)
           VALUES ($1, $2, $3, 'kms://pepper', 'VERIFIED', now() + interval '5 minutes', now())`,
          [otpId, phone, sha256Hex(otpId)],
        );
        await em.query(
          `INSERT INTO customer (id, phone_e164, tel_hash, verified_challenge_id, phone_verified_at, status)
           VALUES ($1, $2, $3, $4, now(), 'ACTIVE')`,
          [cid, phone, createHash('sha256').update(phone).digest(), otpId],
        );
        await em.query(
          `UPDATE otp_challenge SET status = 'CONSUMED', consumed_at = now() WHERE id = $1`,
          [otpId],
        );
        await em.query(
          `INSERT INTO wallet (id, address, key_ref, owner_kind, owner_id, status, live_at)
           VALUES ($1, $2, $3, 'CUSTOMER', $4, 'LIVE', now())`,
          [
            `wal_c_${idx}_${tag}`,
            `0x${randomBytes(20).toString('hex')}`,
            `kms://cus/${cid}`,
            cid,
          ],
        );
      }

      await em.query(
        `INSERT INTO auth_session (id, family_id, subject_kind, customer_id, refresh_token_hash, created_at, expires_at) VALUES
           ($1, $2, 'CUSTOMER', $3, $4, now(), now() + interval '1 day'),
           ($5, $6, 'CUSTOMER', $7, $8, now(), now() + interval '1 day')`,
        [
          customerSessionId,
          `fam_c1_${tag}`,
          customerId,
          sha256Hex(`rt:1:${tag}`),
          customerSameRawSessionId,
          `fam_c2_${tag}`,
          customerSameRawId,
          sha256Hex(`rt:2:${tag}`),
        ],
      );

      await em.query(
        `INSERT INTO coupon_type
           (id, merchant_id, name, name_normalized, face_value, total_supply, status, starts_at, expires_at, live_at)
         VALUES ($1, $2, $3, $4, '100000000000000000000', 100, 'LIVE', now() - interval '1 hour', now() + interval '7 days', now())`,
        [
          couponTypeId,
          sellerA.merchantId,
          `Delist Coupon ${tag}`,
          `delist coupon ${tag}`,
        ],
      );
      await em.query(
        `INSERT INTO coupon_type_chain (coupon_type_id, contract_address, chain_type_id, deployed_block, deployed_tx_hash)
         VALUES ($1, $2, '1', 10, $3)`,
        [couponTypeId, couponContractAddress, sha256Hex(`ctc:${tag}`)],
      );
    });
  });

  afterAll(async () => {
    await app?.close();
  });

  async function merchantBearer(email: string): Promise<string> {
    const res = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email, password: PASSWORD })
      .expect(200);
    return `Bearer ${res.body.accessToken}`;
  }

  async function platformBearer(): Promise<string> {
    const res = await request(app.getHttpServer())
      .post('/api/v1/auth/platform/login')
      .send({ username: platformAdmin.username, password: PASSWORD })
      .expect(200);
    return `Bearer ${res.body.accessToken}`;
  }

  it('admits a merchant delist across 20 concurrent requests with the same Idempotency-Key (T1, T2, T16)', async () => {
    const listingId = `lst_own_${tag}`;
    await seedActiveOrCustomListing({
      listingId,
      sellerKind: 'MERCHANT',
      sellerId: sellerA.merchantId,
      targetStatus: 'ACTIVE',
    });

    const auth = await merchantBearer(sellerA.email);
    const key = `delist-conc-${randomUUID()}`;

    const responses = await Promise.all(
      Array.from({ length: 20 }, () =>
        request(app.getHttpServer())
          .delete(`/api/v1/listings/${listingId}`)
          .set('Authorization', auth)
          .set('Idempotency-Key', key),
      ),
    );

    const accepted = responses.filter((r) => r.status === 202);
    const inProgress = responses.filter((r) => r.status === 409);
    expect(accepted.length).toBeGreaterThanOrEqual(1);
    expect(accepted.length + inProgress.length).toBe(20);
    for (const conflict of inProgress) {
      expect(conflict.body.error.code).toBe('IDEMPOTENCY_KEY_IN_PROGRESS');
    }

    const operationId = accepted[0].body.operationId;
    expect(accepted[0].body).toEqual({
      listingId,
      status: 'ACTIVE',
      operationId,
      stepCount: 1,
    });
    expect(accepted[0].headers.location).toBe(
      `/api/v1/operations/${operationId}`,
    );

    // Subsequent sequential replay returns exact saved 202 response
    const replay = await request(app.getHttpServer())
      .delete(`/api/v1/listings/${listingId}`)
      .set('Authorization', auth)
      .set('Idempotency-Key', key)
      .expect(202);
    expect(replay.body).toEqual(accepted[0].body);

    // Reusing same Idempotency-Key on a different listingId yields 409 IDEMPOTENCY_KEY_REUSED
    const conflict = await request(app.getHttpServer())
      .delete(`/api/v1/listings/lst_other_${tag}`)
      .set('Authorization', auth)
      .set('Idempotency-Key', key)
      .expect(409);
    expect(conflict.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');

    // Verify exactly 1 operation, 1 delistCoupon step, and 1 listing.delete.v1 outbox row
    const rows = await db.query(
      `SELECT o.kind, o.status, o.actor_scope,
              (SELECT array_agg(s.name ORDER BY s.step_index) FROM operation_step s WHERE s.operation_id = o.id) AS steps,
              (SELECT b.topic FROM outbox b WHERE b.operation_id = o.id) AS topic
         FROM operation o
        WHERE o.subject_id = $1 AND o.kind = 'LISTING_DELETE'`,
      [listingId],
    );
    expect(rows).toEqual([
      {
        kind: 'LISTING_DELETE',
        status: 'PENDING',
        actor_scope: `merchant:${sellerA.merchantId}`,
        steps: ['delistCoupon'],
        topic: 'listing.delete.v1',
      },
    ]);
  });

  it('returns identical 404 for missing listings, other merchants, and customer-vs-merchant same ID (F5 · T3, T4, T6)', async () => {
    const sellerBLst = `lst_selb_${tag}`;
    const sellerALst = `lst_sela_${tag}`;
    await seedActiveOrCustomListing({
      listingId: sellerBLst,
      sellerKind: 'MERCHANT',
      sellerId: sellerB.merchantId,
      targetStatus: 'ACTIVE',
    });
    await seedActiveOrCustomListing({
      listingId: sellerALst,
      sellerKind: 'MERCHANT',
      sellerId: sellerA.merchantId,
      targetStatus: 'ACTIVE',
    });

    const authA = await merchantBearer(sellerA.email);
    const missingRes = await request(app.getHttpServer())
      .delete(`/api/v1/listings/lst_nonexistent_${tag}`)
      .set('Authorization', authA)
      .set('Idempotency-Key', randomUUID())
      .expect(404);

    const otherMerchantRes = await request(app.getHttpServer())
      .delete(`/api/v1/listings/${sellerBLst}`)
      .set('Authorization', authA)
      .set('Idempotency-Key', randomUUID())
      .expect(404);

    const customerSameRawBearer = `Bearer ${await tokenSigner.sign(
      { kind: 'CUSTOMER', id: customerSameRawId },
      customerSameRawSessionId,
      3600,
    )}`;
    const wrongKindRes = await request(app.getHttpServer())
      .delete(`/api/v1/listings/${sellerALst}`)
      .set('Authorization', customerSameRawBearer)
      .set('Idempotency-Key', randomUUID())
      .expect(404);

    expect(missingRes.body.error.code).toBe('listing_not_found');
    expect(otherMerchantRes.body.error.code).toBe(missingRes.body.error.code);
    expect(wrongKindRes.body.error.code).toBe(missingRes.body.error.code);
  });

  it('allows PLATFORM_ADMIN to delist any active listing and records actor + metadata.by in operation_event (T7)', async () => {
    const listingId = `lst_adm_target_${tag}`;
    await seedActiveOrCustomListing({
      listingId,
      sellerKind: 'CUSTOMER',
      sellerId: customerId,
      targetStatus: 'ACTIVE',
    });

    const adminAuth = await platformBearer();
    const res = await request(app.getHttpServer())
      .delete(`/api/v1/listings/${listingId}`)
      .set('Authorization', adminAuth)
      .set('Idempotency-Key', randomUUID())
      .expect(202);

    const events = await db.query(
      `SELECT o.actor_scope, e.actor, e.metadata->>'by' AS ordered_by
         FROM operation o
         JOIN operation_event e ON e.operation_id = o.id AND e.seq = 1
        WHERE o.id = $1`,
      [res.body.operationId],
    );
    expect(events).toEqual([
      {
        actor_scope: `admin:${platformAdmin.id}`,
        actor: 'PLATFORM_ADMIN',
        ordered_by: platformAdmin.id,
      },
    ]);
  });

  it('rejects non-ACTIVE listings with 409 LISTING_NOT_ACTIVE (T9, T10, T11) and busy listings with 409 LISTING_BUSY (T12, T13, T14, T15)', async () => {
    const authA = await merchantBearer(sellerA.email);

    for (const status of ['PENDING', 'SOLD', 'DELISTED', 'FAILED'] as const) {
      const id = `lst_${status.toLowerCase()}_${tag}`;
      await seedActiveOrCustomListing({
        listingId: id,
        sellerKind: 'MERCHANT',
        sellerId: sellerA.merchantId,
        targetStatus: status,
      });
      const res = await request(app.getHttpServer())
        .delete(`/api/v1/listings/${id}`)
        .set('Authorization', authA)
        .set('Idempotency-Key', randomUUID())
        .expect(409);
      expect(res.body.error.code).toBe('LISTING_NOT_ACTIVE');
    }

    // T13 / T14 / T15: Active listing blocked by SUBMITTED & MANUAL_REVIEW buy, then allowed once CHAIN_REVERTED
    const busyBuyLst = `lst_buybusy_${tag}`;
    await seedActiveOrCustomListing({
      listingId: busyBuyLst,
      sellerKind: 'MERCHANT',
      sellerId: sellerA.merchantId,
      targetStatus: 'ACTIVE',
    });
    const buyOpId = `op_buy_${tag}`;
    await db.query(
      `INSERT INTO operation (id, actor_scope, kind, subject_id, payload)
       VALUES ($1, $2, 'LISTING_BUY', $3, '{}')`,
      [buyOpId, `customer:${customerId}`, busyBuyLst],
    );
    await db.query(
      `INSERT INTO outbox (id, operation_id, topic, payload)
       VALUES ($1, $2, 'listing.buy.v1', '{}')`,
      [`obx_${buyOpId}`, buyOpId],
    );
    await db.query(`UPDATE operation SET status = 'SUBMITTED' WHERE id = $1`, [
      buyOpId,
    ]);

    const submittedConflict = await request(app.getHttpServer())
      .delete(`/api/v1/listings/${busyBuyLst}`)
      .set('Authorization', authA)
      .set('Idempotency-Key', randomUUID())
      .expect(409);
    expect(submittedConflict.body.error.code).toBe('LISTING_BUSY');

    await db.query(
      `UPDATE operation SET status = 'MANUAL_REVIEW' WHERE id = $1`,
      [buyOpId],
    );
    const reviewConflict = await request(app.getHttpServer())
      .delete(`/api/v1/listings/${busyBuyLst}`)
      .set('Authorization', authA)
      .set('Idempotency-Key', randomUUID())
      .expect(409);
    expect(reviewConflict.body.error.code).toBe('LISTING_BUSY');

    // T15: once LISTING_BUY transitions to CHAIN_REVERTED, delisting succeeds!
    await db.query(
      `UPDATE operation SET status = 'CHAIN_REVERTED' WHERE id = $1`,
      [buyOpId],
    );
    await request(app.getHttpServer())
      .delete(`/api/v1/listings/${busyBuyLst}`)
      .set('Authorization', authA)
      .set('Idempotency-Key', randomUUID())
      .expect(202);

    // T12: second delist on the same listing with a fresh Idempotency-Key hits 409 LISTING_BUSY
    const secondDelist = await request(app.getHttpServer())
      .delete(`/api/v1/listings/${busyBuyLst}`)
      .set('Authorization', authA)
      .set('Idempotency-Key', randomUUID())
      .expect(409);
    expect(secondDelist.body.error.code).toBe('LISTING_BUSY');
  });

  it('validates Idempotency-Key header and authentication', async () => {
    const authA = await merchantBearer(sellerA.email);
    const missingKey = await request(app.getHttpServer())
      .delete(`/api/v1/listings/lst_any_${tag}`)
      .set('Authorization', authA)
      .expect(400);
    expect(missingKey.body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');

    const badKey = await request(app.getHttpServer())
      .delete(`/api/v1/listings/lst_any_${tag}`)
      .set('Authorization', authA)
      .set('Idempotency-Key', 'short')
      .expect(400);
    expect(badKey.body.error.code).toBe('IDEMPOTENCY_KEY_INVALID');

    await request(app.getHttpServer())
      .delete(`/api/v1/listings/lst_any_${tag}`)
      .set('Idempotency-Key', randomUUID())
      .expect(401);
  });
});
