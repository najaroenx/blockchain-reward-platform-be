import 'dotenv/config';
import { Provider } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { CouponTypeBroadcaster } from './coupon-types/infrastructure/coupon-type-broadcaster';
import { connectCouponTypeChain } from './coupon-types/infrastructure/evm-coupon-type-chain';
import {
  couponTypeCreateKind,
  prepareCouponType,
} from './coupon-types/infrastructure/prepare-coupon-type.handler';
import { SignedStepBroadcaster } from './infrastructure/signed-step-broadcaster';
import { ListingCreateCoordinator } from './listings/listing-create-coordinator';
import { connectMarketplaceChain } from './listings/marketplace-chain';
import {
  listingCreateKind,
  prepareListingCreate,
} from './listings/prepare-listing-create.handler';
import {
  listingDeleteKind,
  prepareListingDelete,
} from './listings/prepare-listing-delete.handler';
import { EvmMerchantProvisionChain } from './merchants/merchant-provision-chain';
import { MerchantProvisionCoordinator } from './merchants/merchant-provision-coordinator';
import {
  merchantProvisionKind,
  prepareMerchantProvision,
} from './merchants/prepare-merchant-provision.handler';
import {
  connectPointFactory,
  pointDeployment,
  pointTypeCreateKind,
  preparePointType,
} from './point-types/deploy-point-token';
import { PointConfigurationWorker } from './point-types/point-configuration.worker';
import { OperationHandler } from './runtime/outbox';
import { WorkerSettings } from './runtime/settings';
import { connectThbChain } from './thb-mint/thb-chain';
import {
  prepareThbMint,
  verifySignedMint,
  thbMintKind,
  thbMintStep,
} from './thb-mint/prepare-thb-mint';
import { DepositReconciler } from './thb-mint/deposit-reconciler';
import { WorkerModule } from './worker.module';

async function bootstrap() {
  const env = process.env;
  const settings = WorkerSettings.fromEnvironment(env);
  const handlers = new Map<string, OperationHandler>();
  const providers: Provider[] = [DepositReconciler];
  const chains: { close(): void }[] = [];
  try {
    if (
      env.COUPON_CONTRACT_RUNTIME_HASH ||
      (env.THB_MINT_ENABLED !== 'true' &&
        env.MARKETPLACE_LISTING_ENABLED !== 'true' &&
        env.POINT_DEPLOY_ENABLED !== 'true' &&
        env.MERCHANT_PROVISION_ENABLED !== 'true')
    ) {
      const coupon = await connectCouponTypeChain(env);
      chains.push(coupon);
      handlers.set(couponTypeCreateKind, prepareCouponType(coupon));
      providers.push({
        provide: CouponTypeBroadcaster,
        useFactory: () =>
          new CouponTypeBroadcaster(settings.databaseUrl, coupon),
      });
    }
    if (env.MARKETPLACE_LISTING_ENABLED === 'true') {
      const marketplace = await connectMarketplaceChain(env);
      chains.push(marketplace);
      handlers.set(listingCreateKind, prepareListingCreate(marketplace));
      handlers.set(listingDeleteKind, prepareListingDelete(marketplace));
      providers.push({
        provide: ListingCreateCoordinator,
        useFactory: () =>
          new ListingCreateCoordinator(settings.databaseUrl, marketplace),
      });
    }
    if (env.POINT_DEPLOY_ENABLED === 'true') {
      const points = await connectPointFactory(env);
      chains.push(points);
      handlers.set(pointTypeCreateKind, preparePointType(points));
      providers.push({
        provide: PointConfigurationWorker,
        useFactory: () =>
          new PointConfigurationWorker(settings.databaseUrl, env),
      });
      providers.push({
        provide: Symbol('PointDeploymentBroadcaster'),
        useFactory: () =>
          new SignedStepBroadcaster(
            settings.databaseUrl,
            points,
            pointDeployment(points.ownerAddress),
          ),
      });
    }
    if (env.MERCHANT_PROVISION_ENABLED === 'true') {
      const provisioning = await EvmMerchantProvisionChain.connect(env);
      chains.push(provisioning);
      handlers.set(
        merchantProvisionKind,
        prepareMerchantProvision(provisioning),
      );
      providers.push({
        provide: MerchantProvisionCoordinator,
        useFactory: () =>
          new MerchantProvisionCoordinator(settings.databaseUrl, provisioning),
      });
    }
    if (env.THB_MINT_ENABLED === 'true') {
      const thb = await connectThbChain(env);
      chains.push(thb);
      handlers.set(thbMintKind, prepareThbMint(thb));
      providers.push({
        provide: SignedStepBroadcaster,
        useFactory: () =>
          new SignedStepBroadcaster(settings.databaseUrl, thb, {
            kind: thbMintKind,
            stepName: thbMintStep,
            signerAddress: thb.ownerAddress,
            logPrefix: 'thb_mint',
            verify: verifySignedMint,
            recoverOrphaned: true,
          }),
      });
    }
    const app = await NestFactory.createApplicationContext(
      WorkerModule.register(handlers, env, providers),
      { abortOnError: false },
    );
    app.enableShutdownHooks();
  } catch (error: unknown) {
    for (const chain of chains) chain.close();
    throw error;
  }
}

void bootstrap().catch((error: unknown) => {
  if (error instanceof Error) process.stderr.write(`${error.message}\n`);
  process.exitCode = 2;
});
