import { Subject } from '../../domain/subject';

export interface TokenBinding {
  readonly issuer: string;
  readonly audience: string;
}

export function base64url(input: string | Buffer): string {
  return Buffer.from(input).toString('base64url');
}

export function base64urlDecode(input: string): Buffer {
  return Buffer.from(input, 'base64url');
}

/**
 * Builds the ES256 JWS compact serialization, deferring only the raw
 * (not DER) r||s signature bytes to `signRaw`.
 */
export async function signToken(
  subject: Subject,
  sessionId: string,
  expiresInSeconds: number,
  signRaw: (signingInput: Buffer) => Promise<Buffer>,
  binding?: TokenBinding,
  kid?: string,
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header =
    kid !== undefined
      ? { alg: 'ES256', typ: 'JWT', kid }
      : { alg: 'ES256', typ: 'JWT' };
  const payload: Record<string, unknown> = {
    sub: subject.id,
    kind: subject.kind,
    sid: sessionId,
    iat: now,
    exp: now + expiresInSeconds,
  };
  if (subject.merchantId) {
    payload.merchantId = subject.merchantId;
  }
  if (binding) {
    payload.iss = binding.issuer;
    payload.aud = binding.audience;
  }
  const signingInput = `${base64url(JSON.stringify(header))}.${base64url(
    JSON.stringify(payload),
  )}`;
  const signature = await signRaw(Buffer.from(signingInput));
  return `${signingInput}.${base64url(signature)}`;
}

/**
 * AWS KMS and Vault Transit return ASN.1 DER ECDSA signatures
 * (SEQUENCE { INTEGER r, INTEGER s }); JOSE ES256 requires fixed-width r||s.
 */
export function derToRaw(der: Buffer, coordinateSize = 32): Buffer {
  if (der.length < 6 || der[0] !== 0x30) {
    throw new Error('invalid DER signature: expected a SEQUENCE');
  }
  let offset = 2;
  if ((der[1] & 0x80) !== 0) {
    const lengthBytes = der[1] & 0x7f;
    offset = 2 + lengthBytes;
  }

  function readInteger(pos: number): { value: Buffer; next: number } {
    if (pos + 2 > der.length || der[pos] !== 0x02) {
      throw new Error('invalid DER signature: expected an INTEGER');
    }
    const len = der[pos + 1];
    const start = pos + 2;
    if (start + len > der.length) {
      throw new Error('invalid DER signature: truncated INTEGER');
    }
    let bytes = der.subarray(start, start + len);
    while (bytes.length > coordinateSize && bytes[0] === 0) {
      bytes = bytes.subarray(1);
    }
    if (bytes.length > coordinateSize) {
      throw new Error('invalid DER signature: coordinate exceeds curve size');
    }
    const padded = Buffer.alloc(coordinateSize);
    bytes.copy(padded, coordinateSize - bytes.length);
    return { value: padded, next: start + len };
  }

  const r = readInteger(offset);
  const s = readInteger(r.next);
  if (s.next !== der.length) {
    throw new Error('invalid DER signature: trailing bytes');
  }
  return Buffer.concat([r.value, s.value]);
}
