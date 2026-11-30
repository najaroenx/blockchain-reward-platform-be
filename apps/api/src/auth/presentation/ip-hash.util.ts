import { createHash } from 'node:crypto';
import { Request } from 'express';

export function ipHash(request: Request): Buffer {
  const host = request.ip ?? 'unknown';
  return createHash('sha256').update(host).digest();
}
