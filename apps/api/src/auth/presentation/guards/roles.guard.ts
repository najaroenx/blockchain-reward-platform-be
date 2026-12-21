import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { SubjectKind } from '../../domain/subject';
import { RoleForbiddenException } from '../../application/exceptions/auth.exceptions';
import { AuthenticatedRequest } from './bearer-auth.guard';

export const RequiredRoles =
  Reflector.createDecorator<readonly SubjectKind[]>();

@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const roles = this.reflector.getAllAndOverride(RequiredRoles, [
      context.getHandler(),
      context.getClass(),
    ]);
    const { authContext } = context
      .switchToHttp()
      .getRequest<AuthenticatedRequest>();
    if (!authContext) throw new UnauthorizedException();
    if (!roles?.includes(authContext.subject.kind))
      throw new RoleForbiddenException();
    return true;
  }
}
