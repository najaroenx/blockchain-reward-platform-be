import { randomUUID } from 'node:crypto';
import { Injectable, NestMiddleware, Optional } from '@nestjs/common';
import { NextFunction, Request, Response } from 'express';
import { PinoLoggerService, requestContextStorage } from '@app/logging';

@Injectable()
export class RequestIdMiddleware implements NestMiddleware {
  constructor(@Optional() private readonly logger?: PinoLoggerService) {}

  use(req: Request, res: Response, next: NextFunction): void {
    const requestId =
      (req.headers['x-request-id'] as string | undefined) || randomUUID();
    const startedAt = process.hrtime.bigint();
    res.setHeader('x-request-id', requestId);

    requestContextStorage.run({ requestId }, () => {
      res.on('finish', () => {
        if (
          req.path === '/readyz' &&
          res.statusCode < 400 &&
          req.headers['user-agent'] === 'node'
        ) {
          return;
        }
        const durationMs =
          Number((process.hrtime.bigint() - startedAt) / 100_000n) / 10;
        const fields = {
          method: req.method,
          path: req.path,
          status: res.statusCode,
          durationMs,
        };
        if (res.statusCode >= 500) {
          this.logger?.error('http_request', fields);
        } else if (res.statusCode >= 400) {
          this.logger?.warn('http_request', fields);
        } else {
          this.logger?.log('http_request', fields);
        }
      });
      next();
    });
  }
}
