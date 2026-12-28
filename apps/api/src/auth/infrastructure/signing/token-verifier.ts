import { createVerify, KeyObject } from 'node:crypto';
import { TokenVerificationErrorException } from '../../application/exceptions/auth.exceptions';
import {
  TokenVerifierPort,
  VerifiedToken,
} from '../../application/ports/token-verifier.port';
import { SubjectKind } from '../../domain/subject';
import { toPublicJwk } from './jwk.util';
import { base64urlDecode, TokenBinding } from './jwt';

interface Claims {
  sub: string;
  kind: SubjectKind;
  sid: string;
  exp: number;
  merchantId?: string;
  iss?: string;
  aud?: string;
}

function isClaims(value: unknown): value is Claims {
  const v = value as Partial<Claims> | null;
  return (
    v !== null &&
    typeof v === 'object' &&
    typeof v.sub === 'string' &&
    typeof v.kind === 'string' &&
    typeof v.sid === 'string' &&
    Number.isSafeInteger(v.exp) &&
    (v.merchantId === undefined || typeof v.merchantId === 'string')
  );
}

/**
 * Verifies an ES256 JWS against the configured public key without calling
 * Vault or KMS at request time.
 */
export class Es256TokenVerifier implements TokenVerifierPort {
  private readonly expectedKid: string;

  constructor(
    private readonly publicKey: KeyObject,
    private readonly binding?: TokenBinding,
  ) {
    this.expectedKid = toPublicJwk(publicKey).kid;
  }

  async verify(accessToken: string): Promise<VerifiedToken> {
    try {
      const parts = accessToken.split('.');
      if (parts.length !== 3) {
        throw new Error('malformed token');
      }
      const [headerB64, payloadB64, signatureB64] = parts;

      const header = JSON.parse(
        base64urlDecode(headerB64).toString('utf8'),
      ) as Record<string, unknown> | null;
      if (!header || typeof header !== 'object' || header.alg !== 'ES256') {
        throw new Error('unsupported alg');
      }
      if (
        header.kid !== undefined &&
        (typeof header.kid !== 'string' || header.kid !== this.expectedKid)
      ) {
        throw new Error('unexpected kid');
      }

      const payload = JSON.parse(base64urlDecode(payloadB64).toString('utf8'));
      if (!isClaims(payload)) {
        throw new Error('malformed claims');
      }
      if (payload.exp <= Math.floor(Date.now() / 1000)) {
        throw new Error('expired');
      }
      if (
        this.binding &&
        (payload.iss !== this.binding.issuer ||
          payload.aud !== this.binding.audience)
      ) {
        throw new Error('unexpected issuer or audience');
      }

      const verifier = createVerify('SHA256');
      verifier.update(`${headerB64}.${payloadB64}`);
      verifier.end();
      const signature = base64urlDecode(signatureB64);
      const signatureOk = verifier.verify(
        { key: this.publicKey, dsaEncoding: 'ieee-p1363' },
        signature,
      );
      if (!signatureOk) {
        throw new Error('bad signature');
      }

      return {
        subject: {
          kind: payload.kind,
          id: payload.sub,
          merchantId: payload.merchantId ?? null,
        },
        sessionId: payload.sid,
      };
    } catch {
      throw new TokenVerificationErrorException();
    }
  }
}
