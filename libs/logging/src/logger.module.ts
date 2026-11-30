import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@app/config';
import { PinoLoggerService } from './pino-logger.service';

@Global()
@Module({
  providers: [
    {
      provide: PinoLoggerService,
      useFactory: (config: ConfigService) =>
        new PinoLoggerService('api', config.logLevel),
      inject: [ConfigService],
    },
  ],
  exports: [PinoLoggerService],
})
export class LoggingModule {}
