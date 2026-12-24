import { createHash } from 'node:crypto';
import type { Subject } from '../auth/domain/subject';

export enum IdempotencyOperation {
  CREATE_DEPOSIT = 'CREATE_DEPOSIT',
  CREATE_LISTING = 'CREATE_LISTING',
  DELIST_LISTING = 'DELIST_LISTING',
  CREATE_COUPON_TYPE = 'CREATE_COUPON_TYPE',
  CREATE_POINT_TYPE = 'CREATE_POINT_TYPE',
  REDEEM_COUPON = 'REDEEM_COUPON',
}

export type IdempotencyContext =
  | {
      readonly operation:
        | IdempotencyOperation.CREATE_DEPOSIT
        | IdempotencyOperation.CREATE_POINT_TYPE
        | IdempotencyOperation.REDEEM_COUPON;
      readonly actor: Subject;
    }
  | {
      readonly operation: IdempotencyOperation.CREATE_LISTING;
      readonly actor: {
        readonly kind: 'MERCHANT' | 'CUSTOMER';
        readonly id: string;
      };
    }
  | {
      readonly operation: IdempotencyOperation.DELIST_LISTING;
      readonly actor: {
        readonly kind: 'merchant' | 'customer' | 'admin';
        readonly id: string;
      };
    }
  | {
      readonly operation: IdempotencyOperation.CREATE_COUPON_TYPE;
      readonly actor: { readonly merchantId: string };
    };

// These strings are persisted lookup keys. Route aliases and renames must keep them stable.
export function idempotencyScope(context: IdempotencyContext): string {
  switch (context.operation) {
    case IdempotencyOperation.CREATE_DEPOSIT:
      return `platform:${context.actor.id}:POST:/v1/deposits`;
    case IdempotencyOperation.REDEEM_COUPON:
      return `user:${context.actor.kind}:${context.actor.id}:POST:/v1/coupons/redeem`;
    case IdempotencyOperation.CREATE_POINT_TYPE:
      return `point-type:create:${context.actor.id}`;
    case IdempotencyOperation.CREATE_COUPON_TYPE:
      return `merchant:${context.actor.merchantId}`;
    case IdempotencyOperation.CREATE_LISTING:
      return `${context.actor.kind.toLowerCase()}:${context.actor.id}`;
    case IdempotencyOperation.DELIST_LISTING:
      return `${context.actor.kind}:${context.actor.id}:DELETE:/api/v1/listings`;
  }
}

export function anonScopeForEmail(normalizedEmail: string): string {
  return 'anon:' + createHash('sha256').update(normalizedEmail).digest('hex');
}
