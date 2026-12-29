import { EventEmitter } from 'node:events';
import type { Request, Response } from 'express';
import { getRequestId, type PinoLoggerService } from '@app/logging';
import { RequestIdMiddleware } from './request-id.middleware';

function mockLogger() {
  return {
    log: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  } as unknown as jest.Mocked<
    Pick<PinoLoggerService, 'log' | 'warn' | 'error'>
  >;
}

function runMiddleware(
  middleware: RequestIdMiddleware,
  options: {
    method?: string;
    path?: string;
    statusCode?: number;
    headers?: Record<string, string>;
  } = {},
) {
  const req = {
    method: options.method ?? 'GET',
    path: options.path ?? '/healthz',
    headers: options.headers ?? {},
  } as unknown as Request;

  const emitter = new EventEmitter();
  const responseHeaders: Record<string, string> = {};
  const res = Object.assign(emitter, {
    statusCode: options.statusCode ?? 200,
    setHeader: jest.fn((key: string, value: string) => {
      responseHeaders[key] = value;
    }),
  }) as unknown as Response;

  let observedRequestId: string | undefined;
  middleware.use(req, res, () => {
    observedRequestId = getRequestId();
    emitter.emit('finish');
  });

  return { responseHeaders, observedRequestId };
}

describe('RequestIdMiddleware', () => {
  it('assigns x-request-id and logs 2xx requests at info level', () => {
    const logger = mockLogger();
    const middleware = new RequestIdMiddleware(
      logger as unknown as PinoLoggerService,
    );

    const { responseHeaders, observedRequestId } = runMiddleware(middleware, {
      method: 'GET',
      path: '/healthz',
      statusCode: 200,
    });

    expect(observedRequestId).toBeDefined();
    expect(responseHeaders['x-request-id']).toBe(observedRequestId);
    expect(logger.log).toHaveBeenCalledWith(
      'http_request',
      expect.objectContaining({
        method: 'GET',
        path: '/healthz',
        status: 200,
        durationMs: expect.any(Number),
      }),
    );
  });

  it('logs 4xx at warn level and 5xx at error level', () => {
    const logger = mockLogger();
    const middleware = new RequestIdMiddleware(
      logger as unknown as PinoLoggerService,
    );

    runMiddleware(middleware, {
      method: 'POST',
      path: '/api/v1/point-types',
      statusCode: 404,
      headers: { 'x-request-id': 'req-404' },
    });
    runMiddleware(middleware, {
      method: 'GET',
      path: '/api/v1/me',
      statusCode: 500,
    });

    expect(logger.warn).toHaveBeenCalledWith(
      'http_request',
      expect.objectContaining({
        method: 'POST',
        path: '/api/v1/point-types',
        status: 404,
      }),
    );
    expect(logger.error).toHaveBeenCalledWith(
      'http_request',
      expect.objectContaining({
        method: 'GET',
        path: '/api/v1/me',
        status: 500,
      }),
    );
  });

  it('suppresses healthy container healthcheck probes on /readyz', () => {
    const logger = mockLogger();
    const middleware = new RequestIdMiddleware(
      logger as unknown as PinoLoggerService,
    );

    runMiddleware(middleware, {
      method: 'GET',
      path: '/readyz',
      statusCode: 200,
      headers: { 'user-agent': 'node' },
    });

    expect(logger.log).not.toHaveBeenCalled();
  });
});
