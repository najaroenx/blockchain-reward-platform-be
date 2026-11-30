import {
  CanActivate,
  ExecutionContext,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Request } from 'express';
import { TokenVerificationErrorException } from '../../application/exceptions/auth.exceptions';
import {
  TOKEN_VERIFIER,
  TokenVerifierPort,
  VerifiedToken,
} from '../../application/ports/token-verifier.port';

export interface AuthenticatedRequest extends Request {
  authContext: VerifiedToken;
}

@Injectable()
export class BearerAuthGuard implements CanActivate {
  constructor(
    @Inject(TOKEN_VERIFIER) private readonly verifier: TokenVerifierPort,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const header = request.headers.authorization ?? '';
    if (!header.toLowerCase().startsWith('bearer ')) {
      throw new UnauthorizedException('missing bearer token');
    }
    try {
      request.authContext = await this.verifier.verify(
        header.slice('bearer '.length),
      );
      return true;
    } catch (error) {
      if (error instanceof TokenVerificationErrorException) {
        throw new UnauthorizedException('invalid or expired token');
      }
      throw error;
    }
  }
}
