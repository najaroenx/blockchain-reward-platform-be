import { Injectable } from '@nestjs/common';
import { ApiEnv } from './env.schema';

@Injectable()
export class ConfigService {
  constructor(private readonly env: ApiEnv) {}

  get databaseUrl(): string {
    return this.env.DATABASE_URL;
  }

  get logLevel(): ApiEnv['LOG_LEVEL'] {
    return this.env.LOG_LEVEL;
  }

  get environment(): ApiEnv['APP_ENV'] {
    return this.env.APP_ENV;
  }

  get host(): string {
    return this.env.HOST;
  }

  get port(): number {
    return this.env.PORT;
  }
}
