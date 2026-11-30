import { createHash, randomUUID } from 'node:crypto';

/** This project's convention for hash-shaped columns: lowercase `0x` + 64 hex chars. */
export function hashHex(raw: Buffer): string {
  return '0x' + raw.toString('hex');
}

export function sha256Hex(value: string): string {
  return hashHex(createHash('sha256').update(value).digest());
}

export function recordId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}
