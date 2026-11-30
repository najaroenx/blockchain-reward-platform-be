import { ArgumentsHost, Catch, Logger } from '@nestjs/common';
import { BaseExceptionFilter, HttpAdapterHost } from '@nestjs/core';
import type { Request } from 'express';
import { CouponTypeError } from './coupon-type.error';

@Catch(CouponTypeError)
export class CouponTypeErrorFilter extends BaseExceptionFilter<CouponTypeError> {
  private readonly logger = new Logger(CouponTypeErrorFilter.name);

  constructor(adapterHost: HttpAdapterHost) {
    super(adapterHost.httpAdapter);
  }

  override catch(exception: CouponTypeError, host: ArgumentsHost): void {
    const { method } = host.switchToHttp().getRequest<Request>();
    this.logger.warn({
      event: 'coupon_type_request_rejected',
      method,
      statusCode: exception.getStatus(),
      code: exception.code,
      requestId: exception.requestId,
      field: exception.field,
    });
    super.catch(exception, host);
  }
}
