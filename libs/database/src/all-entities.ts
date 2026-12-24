import { MarketplaceProjectionCheckpointEntity } from './entities/marketplace-projection-checkpoint.entity';
import { MarketplaceListingProjectionEntity } from './entities/marketplace-listing-projection.entity';
import { MerchantAdminEntity } from './entities/merchant-admin.entity';
import { AuthSessionEntity } from './entities/auth-session.entity';
import { AuthEventEntity } from './entities/auth-event.entity';
import { LoginAttemptEntity } from './entities/login-attempt.entity';
import { LoginLockoutEntity } from './entities/login-lockout.entity';
import { IdempotencyKeyEntity } from './entities/idempotency-key.entity';
import { MerchantEntity } from './entities/merchant.entity';
import { WalletEntity } from './entities/wallet.entity';
import { OperationEntity } from './entities/operation.entity';
import { OperationStepEntity } from './entities/operation-step.entity';
import { OutboxEntity } from './entities/outbox.entity';
import { ListingEntity } from './entities/listing.entity';
import { ListingItemEntity } from './entities/listing-item.entity';
import { ReservationEntity } from './entities/reservation.entity';

/**
 * Explicit list, not a glob — `nest-cli.json`'s `webpack: true` bundles the
 * whole app into one `dist/apps/api/main.js`, so a glob built from
 * `__dirname` (as `database.module.ts` used to pass straight to
 * `TypeOrmModule.forRootAsync`) resolves against the bundle's own output
 * directory at runtime, matches nothing on disk, and every entity silently
 * has no metadata — `EntityMetadataNotFoundError` the first time any
 * feature does a real (non-raw-SQL) repository call through
 * `npm run start:dev`/`start:prod`. Add new entities here, not just under
 * `entities/`.
 */
export const allEntities = [
  MarketplaceProjectionCheckpointEntity,
  MarketplaceListingProjectionEntity,
  MerchantAdminEntity,
  AuthSessionEntity,
  AuthEventEntity,
  LoginAttemptEntity,
  LoginLockoutEntity,
  IdempotencyKeyEntity,
  MerchantEntity,
  WalletEntity,
  OperationEntity,
  OperationStepEntity,
  OutboxEntity,
  ListingEntity,
  ListingItemEntity,
  ReservationEntity,
];
