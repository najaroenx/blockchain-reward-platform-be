import { createHash, KeyObject } from 'node:crypto';

export interface PublicJwk {
  readonly kid: string;
  readonly kty: 'EC';
  readonly crv: 'P-256';
  readonly alg: 'ES256';
  readonly use: 'sig';
  readonly x: string;
  readonly y: string;
}

export function toPublicJwk(publicKey: KeyObject): PublicJwk {
  if (publicKey.type !== 'public') {
    throw new Error('JWT signing requires an EC P-256 key');
  }
  let exported: JsonWebKey;
  try {
    exported = publicKey.export({ format: 'jwk' });
  } catch {
    throw new Error('JWT signing requires an EC P-256 key');
  }
  if (
    exported.kty !== 'EC' ||
    exported.crv !== 'P-256' ||
    typeof exported.x !== 'string' ||
    typeof exported.y !== 'string'
  ) {
    throw new Error('JWT signing requires an EC P-256 key');
  }
  // RFC 7638 thumbprint requires lexicographically sorted members with no whitespace.
  const canonical = JSON.stringify({
    crv: 'P-256',
    kty: 'EC',
    x: exported.x,
    y: exported.y,
  });
  const kid = createHash('sha256')
    .update(canonical, 'utf8')
    .digest('base64url');
  return Object.freeze({
    kid,
    kty: 'EC',
    crv: 'P-256',
    alg: 'ES256',
    use: 'sig',
    x: exported.x,
    y: exported.y,
  });
}
