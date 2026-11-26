import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
} from '@nestjs/common';
import { Response } from 'express';
import { getRequestId } from '@app/logging';
import { lookupException } from './exception-registry';

const STATUS_CODES: Record<number, string> = {
  400: 'bad_request',
  401: 'unauthorized',
  403: 'forbidden',
  404: 'not_found',
  409: 'conflict',
  423: 'locked',
  429: 'too_many_requests',
};

@Catch()
export class ErrorEnvelopeFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<Response>();
    const requestId = getRequestId() ?? '';

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const body = exception.getResponse();
      const message = extractMessage(body, exception.message);
      const code = extractCode(body) ?? STATUS_CODES[status] ?? 'error';
      response.status(status).json({ error: { code, message, requestId } });
      return;
    }

    if (exception instanceof Error) {
      const registered = lookupException(exception);
      if (registered) {
        response.status(registered.status).json({
          error: {
            code: registered.code,
            message: exception.message,
            requestId,
          },
        });
        return;
      }
    }

    response.status(500).json({
      error: { code: 'internal_error', message: 'internal error', requestId },
    });
  }
}

function extractMessage(body: unknown, fallback: string): string {
  if (typeof body === 'string') return body;
  if (body && typeof body === 'object' && 'message' in body) {
    const message = (body as { message: unknown }).message;
    return Array.isArray(message) ? message.join('; ') : String(message);
  }
  return fallback;
}

function extractCode(body: unknown): string | undefined {
  if (body && typeof body === 'object' && 'code' in body) {
    return String((body as { code: unknown }).code);
  }
  return undefined;
}
