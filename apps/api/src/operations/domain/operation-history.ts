export const operationKinds = [
  'MERCHANT_PROVISION',
  'CUSTOMER_PROVISION',
  'POINT_TYPE_CREATE',
  'POINT_TRANSFER',
  'COUPON_TYPE_CREATE',
  'COUPON_ISSUE',
  'COUPON_REDEEM',
  'LISTING_CREATE',
  'LISTING_DELETE',
  'LISTING_BUY',
  'THB_MINT',
] as const;

export const operationStatuses = [
  'PENDING',
  'SUBMITTED',
  'CONFIRMED',
  'FINALIZED',
  'CHAIN_REVERTED',
  'ORPHANED',
  'MANUAL_REVIEW',
] as const;

export type OperationKind = (typeof operationKinds)[number];
export type OperationStatus = (typeof operationStatuses)[number];
export type OperationActor =
  | 'SYSTEM'
  | 'MERCHANT_ADMIN'
  | 'CUSTOMER'
  | 'PLATFORM_ADMIN';

export interface OperationEvent {
  readonly seq: number;
  readonly fromStatus: OperationStatus | null;
  readonly toStatus: OperationStatus;
  readonly actor: OperationActor;
  readonly txHash: string | null;
  readonly createdAt: string;
}

export interface OperationStep {
  readonly index: number;
  readonly name: string;
  readonly status: Exclude<OperationStatus, 'MANUAL_REVIEW'>;
  readonly txHash: string | null;
  readonly nonce: number | null;
}

export interface OperationRecord {
  readonly operationId: string;
  readonly kind: OperationKind;
  readonly status: OperationStatus;
  readonly createdAt: string;
  readonly finalizedAt: string | null;
  readonly errorNote: string | null;
  readonly steps: readonly OperationStep[];
  readonly events: readonly OperationEvent[];
}

export interface OperationSummary {
  readonly operationId: string;
  readonly kind: OperationKind;
  readonly status: OperationStatus;
  readonly eventSeq: number;
  readonly createdAt: string;
}

export interface OperationDetail extends OperationRecord {
  readonly eventSeq: number;
  readonly terminal: boolean;
}

export function latestHistoryEvent(
  record: OperationRecord,
): OperationEvent | undefined {
  let previous: OperationEvent | undefined;
  for (const event of record.events) {
    if (
      event.seq !== (previous?.seq ?? 0) + 1 ||
      event.fromStatus !== (previous?.toStatus ?? null)
    ) {
      return;
    }
    previous = event;
  }
  return previous?.toStatus === record.status ? previous : undefined;
}

export function isTerminal(status: OperationStatus): boolean {
  return status === 'FINALIZED' || status === 'CHAIN_REVERTED';
}
