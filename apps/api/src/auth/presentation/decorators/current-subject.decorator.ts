import { createParamDecorator, ExecutionContext } from '@nestjs/common';
import { VerifiedToken } from '../../application/ports/token-verifier.port';
import { AuthenticatedRequest } from '../guards/bearer-auth.guard';

export const CurrentAuthContext = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): VerifiedToken => {
    const request = ctx.switchToHttp().getRequest<AuthenticatedRequest>();
    return request.authContext;
  },
);
