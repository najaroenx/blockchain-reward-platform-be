import { createHash } from 'node:crypto';
import { Request } from 'express';

export function clientIp(request: Request): string {
  return request.ip || request.socket?.remoteAddress || 'unknown';
}

export function ipHash(request: Request): Buffer {
  return createHash('sha256').update(clientIp(request)).digest();
}
