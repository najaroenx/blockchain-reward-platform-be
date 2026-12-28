import {
  CanActivate,
  createParamDecorator,
  ExecutionContext,
  Inject,
  Injectable,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { createPublicKey } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { TokenVerificationErrorException } from '../auth/application/exceptions/auth.exceptions';
import { TokenVerifierPort } from '../auth/application/ports/token-verifier.port';
import { CouponTypeError, unauthorized } from './coupon-type.error';

const claimsSchema = z.object({
  sub: z.string().min(1),
  mid: z.string().min(1),
  sid: z.string().min(1),
  jti: z.string().min(1),
  kind: z.literal('MERCHANT_ADMIN'),
  iat: z.number().int(),
  exp: z.number().int(),
});

export interface MerchantIdentity {
  readonly adminId: string;
  readonly merchantId: string;
  readonly sessionId: string;
}

type MerchantTokenVerifier = (token: string) => Promise<MerchantIdentity>;
export const COUPON_TOKEN_VERIFIER = Symbol('COUPON_TOKEN_VERIFIER');

export async function configureCouponTokenVerifier(
  env: NodeJS.ProcessEnv,
  authVerifier: TokenVerifierPort,
): Promise<MerchantTokenVerifier> {
  const file = env.COUPON_JWT_PUBLIC_KEY_FILE;
  const issuer = env.COUPON_JWT_ISSUER;
  const audience = env.COUPON_JWT_AUDIENCE;
  if (!file && !issuer && !audience) {
    return async (token) => {
      try {
        const { subject, sessionId } = await authVerifier.verify(token);
        if (
          subject.kind !== 'MERCHANT_ADMIN' ||
          typeof subject.id !== 'string' ||
          !subject.id ||
          typeof sessionId !== 'string' ||
          !sessionId
        ) {
          throw unauthorized();
        }
        if (typeof subject.merchantId !== 'string' || !subject.merchantId) {
          throw new CouponTypeError(
            403,
            'MERCHANT_REQUIRED',
            'Merchant onboarding is required before managing coupon types.',
          );
        }
        return {
          adminId: subject.id,
          merchantId: subject.merchantId,
          sessionId,
        };
      } catch (error) {
        if (error instanceof TokenVerificationErrorException) {
          throw unauthorized();
        }
        throw error;
      }
    };
  }
  if (!file || !issuer || !audience) {
    throw new Error(
      'Coupon JWT verification requires a public key file, issuer and audience.',
    );
  }
  const key = createPublicKey(await readFile(file));
  if (
    key.asymmetricKeyType !== 'rsa' ||
    (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048
  ) {
    throw new Error(
      'Coupon JWT verification requires an RSA public key of at least 2048 bits.',
    );
  }
  const jwt = new JwtService({
    publicKey: key.export({ type: 'spki', format: 'pem' }),
    verifyOptions: { algorithms: ['RS256'], issuer, audience },
  });
  return async (token) => {
    try {
      const payload: unknown = await jwt.verifyAsync(token);
      const claims = claimsSchema.parse(payload);
      return {
        adminId: claims.sub,
        merchantId: claims.mid,
        sessionId: claims.sid,
      };
    } catch {
      throw unauthorized();
    }
  };
}

interface MerchantRequest {
  headers: { authorization?: string };
  merchantIdentity?: MerchantIdentity;
}

@Injectable()
export class CouponMerchantGuard implements CanActivate {
  constructor(
    @Inject(COUPON_TOKEN_VERIFIER)
    private readonly verify: MerchantTokenVerifier,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<MerchantRequest>();
    const token = /^Bearer ([^\s]+)$/i.exec(
      request.headers.authorization ?? '',
    )?.[1];
    if (!token) throw unauthorized();
    request.merchantIdentity = await this.verify(token);
    return true;
  }
}

export const CouponMerchant = createParamDecorator(
  (_data: unknown, context: ExecutionContext): MerchantIdentity => {
    const identity = context
      .switchToHttp()
      .getRequest<MerchantRequest>().merchantIdentity;
    if (!identity) throw unauthorized();
    return identity;
  },
);
