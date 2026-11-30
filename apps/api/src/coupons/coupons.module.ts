import { Module } from '@nestjs/common';

/**
 * Empty on purpose — ported from legacy-python's coupons package skeleton
 * (domain/application/infrastructure/presentation all empty). Only exists
 * to give coupons a boundary in the dependency graph before any of its
 * layers are implemented.
 */
@Module({})
export class CouponsModule {}
