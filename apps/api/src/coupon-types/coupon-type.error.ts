import { HttpException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';

export class CouponTypeError extends HttpException {
  readonly requestId: string;

  constructor(
    status: number,
    readonly code: string,
    message: string,
    readonly field?: string,
  ) {
    const requestId = randomUUID();
    super(
      {
        error: {
          code,
          message,
          requestId,
          ...(field ? { details: { field } } : {}),
        },
      },
      status,
    );
    this.requestId = requestId;
  }
}

export function validationError(
  field: string,
  message: string,
): CouponTypeError {
  return new CouponTypeError(400, 'VALIDATION_FAILED', message, field);
}

export function merchantNotReady(): CouponTypeError {
  return new CouponTypeError(
    422,
    'MERCHANT_WALLET_NOT_READY',
    'ร้านยังไม่พร้อมสร้างประเภทคูปอง ต้องมีสถานะ ACTIVE',
  );
}

export function unauthorized(): CouponTypeError {
  return new CouponTypeError(
    401,
    'UNAUTHORIZED',
    'ต้องใช้ Bearer access token ของผู้ดูแลร้านที่ถูกต้อง',
  );
}
