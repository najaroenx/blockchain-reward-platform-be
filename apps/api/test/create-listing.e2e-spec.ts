import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { Argon2PasswordHasher } from '../src/auth/infrastructure/hashing/argon2-password-hasher';

interface MerchantFixture {
  merchantId: string;
  adminId: string;
  email: string;
  walletAddress: string | null;
}

const PASSWORD = 'correct-horse-battery-staple';
const PATH = '/api/v1/listings';

function makeMerchant(withWallet = true): MerchantFixture {
  const id = randomUUID().replaceAll('-', '').slice(0, 12);
  return {
    merchantId: `mch_lst_${id}`,
    adminId: `adm_lst_${id}`,
    email: `listing-${id}@shop.co.th`,
    walletAddress: withWallet ? `0x${randomBytes(20).toString('hex')}` : null,
  };
}

function sha256Hex(value: string): string {
  return '0x' + createHash('sha256').update(value, 'utf8').digest('hex');
}

describe('Create listing (POST /api/v1/listings, e2e)', () => {
  let app: INestApplication;
  let db: DataSource;

  const seller = makeMerchant(true);
  const marketer = makeMerchant(true);
  const pendingMerchant = makeMerchant(false);
  const noWalletMerchant = makeMerchant(false);

  const couponTypeId = `ct_lst_${randomUUID()
    .replaceAll('-', '')
    .slice(0, 12)}`;
  const couponContractAddress = `0x${randomBytes(20).toString('hex')}`;
  const livePointTypeId = `pt_live_${randomUUID()
    .replaceAll('-', '')
    .slice(0, 12)}`;
  const draftPointTypeId = `pt_draft_${randomUUID()
    .replaceAll('-', '')
    .slice(0, 12)}`;
  const pointTokenAddress = `0x${randomBytes(20).toString('hex')}`;

  const sellerCodes = [1, 2, 3, 4].map(
    (n) => `cc_sel_${n}_${randomUUID().replaceAll('-', '').slice(0, 8)}`,
  );
  const marketerCodes = [1, 2].map(
    (n) => `cc_mkt_${n}_${randomUUID().replaceAll('-', '').slice(0, 8)}`,
  );
  const unheldCode = `cc_unheld_${randomUUID()
    .replaceAll('-', '')
    .slice(0, 8)}`;

  beforeAll(async () => {
    const moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    await app.init();
    db = app.get(DataSource);

    const passwordHash = await new Argon2PasswordHasher().hash(PASSWORD);

    for (const m of [seller, marketer, pendingMerchant, noWalletMerchant]) {
      const isPending = m === pendingMerchant;
      await db.query(
        `INSERT INTO merchant (id, name, status, activated_at)
         VALUES ($1, $2, $3, $4)`,
        [
          m.merchantId,
          'Listing E2E Merchant',
          isPending ? 'PENDING' : 'ACTIVE',
          isPending ? null : new Date(),
        ],
      );
      await db.query(
        `INSERT INTO merchant_admin (id, merchant_id, email, email_normalized, password_hash, display_name)
         VALUES ($1, $2, $3, $3, $4, 'Owner')`,
        [m.adminId, m.merchantId, m.email, passwordHash],
      );
      if (m.walletAddress) {
        await db.query(
          `INSERT INTO wallet (id, address, key_ref, owner_kind, owner_id, status, live_at)
           VALUES ($1, $2, 'local/test', 'MERCHANT', $3, 'LIVE', now())`,
          [`wal_${randomUUID()}`, m.walletAddress, m.merchantId],
        );
      }
    }

    await db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO coupon_type
           (id, merchant_id, name, name_normalized, face_value, total_supply, status, starts_at, expires_at, live_at)
         VALUES ($1, $2, 'E2E Coupon 100', 'e2e coupon 100', '100000000000000000000', 100, 'LIVE',
                 now() - interval '1 day', now() + interval '90 days', now())`,
        [couponTypeId, seller.merchantId],
      );
      await tx.query(
        `INSERT INTO coupon_type_chain
           (coupon_type_id, contract_address, chain_type_id, deployed_block, deployed_tx_hash)
         VALUES ($1, $2, '77', 1001, $3)`,
        [couponTypeId, couponContractAddress, sha256Hex(couponTypeId)],
      );
    });

    for (const codeId of sellerCodes) {
      await db.query(
        `INSERT INTO coupon_code
           (id, coupon_type_id, code_hash, code_ref, state, holder_kind, holder_id, held_at)
         VALUES ($1, $2, $3, $4, 'HELD', 'MERCHANT', $5, now())`,
        [
          codeId,
          couponTypeId,
          sha256Hex(`secret:${codeId}`),
          sha256Hex(codeId),
          seller.merchantId,
        ],
      );
    }

    for (const codeId of marketerCodes) {
      await db.query(
        `INSERT INTO coupon_code
           (id, coupon_type_id, code_hash, code_ref, state, holder_kind, holder_id, held_at)
         VALUES ($1, $2, $3, $4, 'HELD', 'MERCHANT', $5, now())`,
        [
          codeId,
          couponTypeId,
          sha256Hex(`secret:${codeId}`),
          sha256Hex(codeId),
          marketer.merchantId,
        ],
      );
    }

    await db.query(
      `INSERT INTO coupon_code
         (id, coupon_type_id, code_hash, code_ref, state, holder_kind, holder_id, held_at)
       VALUES ($1, $2, $3, $4, 'ISSUED', NULL, NULL, NULL)`,
      [
        unheldCode,
        couponTypeId,
        sha256Hex(`secret:${unheldCode}`),
        sha256Hex(unheldCode),
      ],
    );

    await db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO point_type
           (id, merchant_id, name, name_normalized, symbol, decimals, status, live_at, business_model, lot_policy)
         VALUES ($1, $2, 'Marketer Points', 'marketer points', 'MKP', 18, 'LIVE', now(), 2, 'FEFO_ONLY')`,
        [livePointTypeId, marketer.merchantId],
      );
      await tx.query(
        `INSERT INTO point_type_chain
           (point_type_id, contract_address, deployed_block, deployed_tx_hash,
            business_model, lot_policy, configured_block, configured_tx_hash)
         VALUES ($1, $2, 1005, $3, 2, 'FEFO_ONLY', 1006, $4)`,
        [
          livePointTypeId,
          pointTokenAddress,
          sha256Hex(`deploy:${livePointTypeId}`),
          sha256Hex(`cfg:${livePointTypeId}`),
        ],
      );
    });

    await db.query(
      `INSERT INTO point_type
         (id, merchant_id, name, name_normalized, symbol, decimals, status)
       VALUES ($1, $2, 'Draft Points', 'draft points', 'DRP', 18, 'REQUESTED')`,
      [draftPointTypeId, marketer.merchantId],
    );
  });

  afterAll(async () => {
    const merchants = [seller, marketer, pendingMerchant, noWalletMerchant];
    const merchantIds = merchants.map((m) => m.merchantId);
    const adminIds = merchants.map((m) => m.adminId);
    const scopes = merchantIds.map((id) => `merchant:${id}`);
    const identifiers = merchants.map(({ email }) => sha256Hex(email));

    try {
      if (db?.isInitialized) {
        await db.query('DELETE FROM idempotency_key WHERE scope = ANY($1)', [
          scopes,
        ]);
        await db.query(
          'DELETE FROM reservation WHERE operation_id IN (SELECT id FROM operation WHERE actor_scope = ANY($1))',
          [scopes],
        );
        await db.query('DELETE FROM listing WHERE seller_id = ANY($1)', [
          merchantIds,
        ]);
        await db.query('DELETE FROM operation WHERE actor_scope = ANY($1)', [
          scopes,
        ]);
        await db.query('DELETE FROM coupon_code WHERE coupon_type_id = $1', [
          couponTypeId,
        ]);
        await db.transaction(async (tx) => {
          await tx.query(
            'DELETE FROM coupon_type_chain WHERE coupon_type_id = $1',
            [couponTypeId],
          );
          await tx.query('DELETE FROM coupon_type WHERE id = $1', [
            couponTypeId,
          ]);
          await tx.query(
            'DELETE FROM point_type_chain WHERE point_type_id = $1',
            [livePointTypeId],
          );
          await tx.query('DELETE FROM point_type WHERE id = ANY($1)', [
            [livePointTypeId, draftPointTypeId],
          ]);
        });
        await db.query(
          "DELETE FROM wallet WHERE owner_kind = 'MERCHANT' AND owner_id = ANY($1)",
          [merchantIds],
        );
        await db.query(
          'DELETE FROM login_attempt WHERE identifier_hash = ANY($1)',
          [identifiers],
        );
        await db.query('DELETE FROM auth_event WHERE subject_id = ANY($1)', [
          adminIds,
        ]);
        await db.query(
          'DELETE FROM auth_session WHERE merchant_admin_id = ANY($1)',
          [adminIds],
        );
        await db.query('DELETE FROM merchant_admin WHERE id = ANY($1)', [
          adminIds,
        ]);
        await db.query('DELETE FROM merchant WHERE id = ANY($1)', [
          merchantIds,
        ]);
      }
    } finally {
      await app?.close();
    }
  });

  async function bearer(account: MerchantFixture): Promise<string> {
    const login = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email: account.email, password: PASSWORD })
      .expect(200);
    return `Bearer ${String(login.body.accessToken)}`;
  }

  it('admits a Seller THB listing atomically and replays identical 202 across concurrent retries', async () => {
    const auth = await bearer(seller);
    const key = randomUUID();
    const body = {
      couponTypeId,
      unitPrice: '80000000000000000000',
      quantity: 2,
    };

    const replies = await Promise.all(
      Array.from({ length: 10 }, () =>
        request(app.getHttpServer())
          .post(PATH)
          .set('Authorization', auth)
          .set('Idempotency-Key', key)
          .send(body)
          .expect(202),
      ),
    );

    const accepted = replies[0].body;
    expect(accepted).toMatchObject({
      couponTypeId,
      unitPrice: '80000000000000000000',
      quantity: 2,
      totalPrice: '160000000000000000000',
      paymentKind: 'THB',
      pointTypeId: null,
      status: 'PENDING',
      stepCount: 2,
    });
    for (const reply of replies) {
      expect(reply.body).toEqual(accepted);
      expect(reply.headers.location).toBe(
        `/api/v1/operations/${String(accepted.operationId)}`,
      );
    }

    const dbCheck = await db.query<
      Array<{
        status: string;
        quantity: number;
        item_count: number;
        op_kind: string;
        op_status: string;
        steps: string[];
        topic: string;
        outbox_payload: Record<string, unknown>;
        coupon_reservations: number;
        listing_reservations: number;
      }>
    >(
      `SELECT l.status,
              l.quantity,
              (SELECT count(*)::int FROM listing_item i WHERE i.listing_id = l.id) AS item_count,
              o.kind AS op_kind,
              o.status AS op_status,
              (SELECT array_agg(s.name ORDER BY s.step_index)
                 FROM operation_step s WHERE s.operation_id = o.id) AS steps,
              b.topic,
              b.payload AS outbox_payload,
              (SELECT count(*)::int FROM reservation r
                WHERE r.operation_id = o.id AND r.subject_type = 'COUPON_UNIT' AND r.released_at IS NULL) AS coupon_reservations,
              (SELECT count(*)::int FROM reservation r
                WHERE r.operation_id = o.id AND r.subject_type = 'LISTING' AND r.released_at IS NULL) AS listing_reservations
         FROM listing l
         JOIN operation o ON o.subject_id = l.id
         JOIN outbox b ON b.operation_id = o.id
        WHERE l.id = $1`,
      [accepted.listingId],
    );

    expect(dbCheck).toHaveLength(1);
    expect(dbCheck[0]).toMatchObject({
      status: 'PENDING',
      quantity: 2,
      item_count: 2,
      op_kind: 'LISTING_CREATE',
      op_status: 'PENDING',
      steps: ['setApprovalForAll', 'listCoupon'],
      topic: 'listing.create.v1',
      coupon_reservations: 2,
      listing_reservations: 1,
    });
    expect(dbCheck[0].outbox_payload).toMatchObject({
      paymentKind: 'THB',
      pointTypeId: null,
      paymentTokenAddress: null,
      chainTypeId: '77',
    });

    // Reusing the same Idempotency-Key with a different unitPrice yields 409
    const conflict = await request(app.getHttpServer())
      .post(PATH)
      .set('Authorization', auth)
      .set('Idempotency-Key', key)
      .send({ ...body, unitPrice: '90000000000000000000' })
      .expect(409);
    expect(conflict.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('admits a Marketer POINT listing with a LIVE pointTypeId and records the ERC-20 payment token address', async () => {
    const auth = await bearer(marketer);
    const response = await request(app.getHttpServer())
      .post(PATH)
      .set('Authorization', auth)
      .set('Idempotency-Key', randomUUID())
      .send({
        couponTypeId,
        unitPrice: '500000000000000000000',
        quantity: 2,
        pointTypeId: livePointTypeId,
      })
      .expect(202);

    expect(response.body).toMatchObject({
      quantity: 2,
      totalPrice: '1000000000000000000000',
      paymentKind: 'POINT',
      pointTypeId: livePointTypeId,
      status: 'PENDING',
      stepCount: 2,
    });

    const rows = await db.query<Array<{ payload: Record<string, unknown> }>>(
      `SELECT payload FROM outbox WHERE operation_id = $1`,
      [response.body.operationId],
    );
    expect(rows[0].payload).toMatchObject({
      paymentKind: 'POINT',
      pointTypeId: livePointTypeId,
      paymentTokenAddress: pointTokenAddress,
    });
  });

  it('rejects insufficient available coupons (422) and non-LIVE point types (422)', async () => {
    const sellerAuth = await bearer(seller);
    const marketerAuth = await bearer(marketer);

    // Seller held 4 codes and listed 2 above -> requesting 3 exceeds remaining 2 -> 422
    const exceedsAvailable = await request(app.getHttpServer())
      .post(PATH)
      .set('Authorization', sellerAuth)
      .set('Idempotency-Key', randomUUID())
      .send({
        couponTypeId,
        unitPrice: '80000000000000000000',
        quantity: 3,
      })
      .expect(422);
    expect(exceedsAvailable.body.error.code).toBe(
      'insufficient_coupon_balance',
    );

    // Marketer held 2 codes and already listed 2 above -> 0 left -> 422
    const noRemaining = await request(app.getHttpServer())
      .post(PATH)
      .set('Authorization', marketerAuth)
      .set('Idempotency-Key', randomUUID())
      .send({
        couponTypeId,
        unitPrice: '80000000000000000000',
        quantity: 1,
      })
      .expect(422);
    expect(noRemaining.body.error.code).toBe('insufficient_coupon_balance');

    // Draft (non-LIVE) pointTypeId -> 422
    const unreadyPoint = await request(app.getHttpServer())
      .post(PATH)
      .set('Authorization', sellerAuth)
      .set('Idempotency-Key', randomUUID())
      .send({
        couponTypeId,
        unitPrice: '80000000000000000000',
        quantity: 1,
        pointTypeId: draftPointTypeId,
      })
      .expect(422);
    expect(unreadyPoint.body.error.code).toBe('point_type_not_ready');
  });

  it('rejects unauthenticated (401), missing Idempotency-Key (400), inactive merchant (403), and missing wallet (422)', async () => {
    await request(app.getHttpServer())
      .post(PATH)
      .set('Idempotency-Key', randomUUID())
      .send({
        couponTypeId,
        unitPrice: '100',
        quantity: 1,
      })
      .expect(401);

    const sellerAuth = await bearer(seller);
    const missingKey = await request(app.getHttpServer())
      .post(PATH)
      .set('Authorization', sellerAuth)
      .send({
        couponTypeId,
        unitPrice: '100',
        quantity: 1,
      })
      .expect(400);
    expect(missingKey.body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');

    const pendingAuth = await bearer(pendingMerchant);
    const inactive = await request(app.getHttpServer())
      .post(PATH)
      .set('Authorization', pendingAuth)
      .set('Idempotency-Key', randomUUID())
      .send({
        couponTypeId,
        unitPrice: '100',
        quantity: 1,
      })
      .expect(403);
    expect(inactive.body.error.code).toBe('seller_not_active');

    const noWalletAuth = await bearer(noWalletMerchant);
    const noWallet = await request(app.getHttpServer())
      .post(PATH)
      .set('Authorization', noWalletAuth)
      .set('Idempotency-Key', randomUUID())
      .send({
        couponTypeId,
        unitPrice: '100',
        quantity: 1,
      })
      .expect(422);
    expect(noWallet.body.error.code).toBe('seller_wallet_not_ready');
  });
});
