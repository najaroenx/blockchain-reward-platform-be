import { Injectable, Logger } from '@nestjs/common';
import { MerchantIdentity } from './coupon-type.auth';
import {
  AcceptedCouponType,
  CouponStatus,
  CouponTypeView,
  CreateCouponType,
} from './coupon-type.dto';

export abstract class CouponTypeRepository {
  abstract admit(
    identity: MerchantIdentity,
    key: string,
    draft: CreateCouponType,
  ): Promise<{ body: AcceptedCouponType; replayed: boolean }>;

  abstract list(
    identity: MerchantIdentity,
    status?: CouponStatus,
  ): Promise<CouponTypeView[]>;
}

@Injectable()
export class CouponTypeService {
  private readonly logger = new Logger(CouponTypeService.name);

  constructor(private readonly repository: CouponTypeRepository) {}

  async create(
    identity: MerchantIdentity,
    key: string,
    draft: CreateCouponType,
  ) {
    const { body, replayed } = await this.repository.admit(
      identity,
      key,
      draft,
    );
    if (!replayed) {
      this.logger.log({
        event: 'coupon_type_requested',
        couponTypeId: body.couponTypeId,
        operationId: body.operationId,
        merchantId: identity.merchantId,
        status: body.status,
      });
    }
    return body;
  }

  async list(identity: MerchantIdentity, status?: CouponStatus) {
    return { couponTypes: await this.repository.list(identity, status) };
  }
}
