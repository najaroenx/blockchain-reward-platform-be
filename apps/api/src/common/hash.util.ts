import { createHash, randomUUID } from 'node:crypto';

export enum HashPrefix {
  OP = 'op',
  DEPOSIT = 'dep',
  OBX = 'obx',
  IK = 'ik',
  LISTING = 'lst',
  MERCHANT = 'mch',
  ADMIN = 'adm',
  WALLET = 'wal',
  SESSION = 'ses',
  FAMILY = 'fam',
  AUTH_EVENT = 'aev',
  LOGIN_ATTEMPT = 'la',
  POINT_TYPE = 'pt',
  COUPON_TYPE = 'ct',
  STEP = 'st',
}

/** This project's convention for hash-shaped columns: lowercase `0x` + 64 hex chars. */
export function hashHex(raw: Buffer): string {
  return '0x' + raw.toString('hex');
}

export function sha256Hex(value: string): string {
  return hashHex(createHash('sha256').update(value).digest());
}

export function recordId(prefix: HashPrefix): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}
