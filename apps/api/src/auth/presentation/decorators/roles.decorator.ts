import { applyDecorators, UseGuards } from '@nestjs/common';
import { SubjectKind } from '../../domain/subject';
import { BearerAuthGuard } from '../guards/bearer-auth.guard';
import { RequiredRoles, RolesGuard } from '../guards/roles.guard';

export function Roles(first: SubjectKind, ...others: SubjectKind[]) {
  return applyDecorators(
    RequiredRoles([first, ...others]),
    UseGuards(BearerAuthGuard, RolesGuard),
  );
}
