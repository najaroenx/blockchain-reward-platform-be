import {
  IdempotencyOperation,
  idempotencyScope,
  anonScopeForEmail,
} from './idempotency-scope';

describe('persisted idempotency scopes', () => {
  const actor = {
    kind: 'MERCHANT_ADMIN',
    id: 'adm_1',
    merchantId: 'mch_1',
  } as const;

  it('preserves the platform ID and canonical deposit path', () => {
    expect(
      idempotencyScope({
        operation: IdempotencyOperation.CREATE_DEPOSIT,
        actor: { kind: 'PLATFORM_ADMIN', id: 'plat_1' },
      }),
    ).toBe('platform:plat_1:POST:/v1/deposits');
  });

  it('scopes listings by seller and coupon types by merchant', () => {
    expect(
      idempotencyScope({
        operation: IdempotencyOperation.CREATE_LISTING,
        actor: { kind: 'MERCHANT', id: actor.merchantId },
      }),
    ).toBe('merchant:mch_1');
    expect(
      idempotencyScope({
        operation: IdempotencyOperation.CREATE_LISTING,
        actor: { kind: 'CUSTOMER', id: 'cus_1' },
      }),
    ).toBe('customer:cus_1');
    expect(
      idempotencyScope({
        operation: IdempotencyOperation.CREATE_COUPON_TYPE,
        actor,
      }),
    ).toBe('merchant:mch_1');
    expect(
      idempotencyScope({
        operation: IdempotencyOperation.DELIST_LISTING,
        actor: { kind: 'merchant', id: 'mch_1' },
      }),
    ).toBe('merchant:mch_1:DELETE:/api/v1/listings');
    expect(
      idempotencyScope({
        operation: IdempotencyOperation.DELIST_LISTING,
        actor: { kind: 'admin', id: 'plat_1' },
      }),
    ).toBe('admin:plat_1:DELETE:/api/v1/listings');
  });

  it('keeps separate keys per caller for point types and redemptions', () => {
    expect(
      idempotencyScope({
        operation: IdempotencyOperation.CREATE_POINT_TYPE,
        actor,
      }),
    ).toBe('point-type:create:adm_1');
    expect(
      idempotencyScope({
        operation: IdempotencyOperation.REDEEM_COUPON,
        actor,
      }),
    ).toBe('user:MERCHANT_ADMIN:adm_1:POST:/v1/coupons/redeem');
    expect(
      idempotencyScope({
        operation: IdempotencyOperation.REDEEM_COUPON,
        actor: { kind: 'CUSTOMER', id: 'cus_1' },
      }),
    ).toBe('user:CUSTOMER:cus_1:POST:/v1/coupons/redeem');
  });

  it('keeps anonymous signup hashes unprefixed after anon:', () => {
    expect(anonScopeForEmail('admin@example.com')).toMatch(
      /^anon:[0-9a-f]{64}$/,
    );
  });
});
