import { Injectable, LoggerService } from '@nestjs/common';
import pino, { Logger as Pino } from 'pino';
import { redact } from './redact';
import { getRequestId } from './request-context';

@Injectable()
export class PinoLoggerService implements LoggerService {
  private readonly pino: Pino;
  private readonly role: string;

  constructor(role: string, level: string) {
    this.role = role;
    this.pino = pino({ level: mapLevel(level) });
  }

  log(event: string, fields?: Record<string, unknown>): void {
    this.write('info', event, fields);
  }

  error(event: string, fields?: Record<string, unknown>): void {
    this.write('error', event, fields);
  }

  warn(event: string, fields?: Record<string, unknown>): void {
    this.write('warn', event, fields);
  }

  debug(event: string, fields?: Record<string, unknown>): void {
    this.write('debug', event, fields);
  }

  verbose(event: string, fields?: Record<string, unknown>): void {
    this.write('trace', event, fields);
  }

  private write(
    level: 'info' | 'error' | 'warn' | 'debug' | 'trace',
    event: string,
    fields?: Record<string, unknown>,
  ): void {
    const payload = redact({
      role: this.role,
      event,
      requestId: getRequestId(),
      fields: fields ?? {},
    }) as Record<string, unknown>;
    this.pino[level](
      payload,
      typeof event === 'string' ? event : 'application_event',
    );
  }
}

function mapLevel(level: string): string {
  const levels: Record<string, string> = {
    trace: 'trace',
    warn: 'warn',
    fatal: 'fatal',
  };
  return levels[level] ?? level;
}
