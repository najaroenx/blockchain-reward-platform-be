import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { BearerAuthGuard } from '../auth/presentation/guards/bearer-auth.guard';
import { registerException } from '../common/http/exception-registry';
import { OperationHistoryUseCase } from './application/operation-history.use-case';
import {
  OperationHistoryUnavailable,
  OperationNotFound,
  OperationSessionInvalid,
} from './application/operation-read.exceptions';
import { OperationReader } from './application/ports/operation-reader.port';
import { SqlOperationReader } from './infrastructure/sql-operation-reader';
import { OperationsController } from './presentation/operations.controller';
import { OperationsReadGuard } from './presentation/operations-read.guard';

registerException(OperationHistoryUnavailable, 503, 'OPERATIONS_UNAVAILABLE');
registerException(OperationNotFound, 404, 'OPERATION_NOT_FOUND');
registerException(OperationSessionInvalid, 401, 'UNAUTHENTICATED');

@Module({
  imports: [AuthModule],
  controllers: [OperationsController],
  providers: [
    OperationsReadGuard,
    BearerAuthGuard,
    { provide: OperationReader, useClass: SqlOperationReader },
    {
      provide: OperationHistoryUseCase,
      useFactory: (reader: OperationReader) =>
        new OperationHistoryUseCase(reader),
      inject: [OperationReader],
    },
  ],
})
export class OperationsModule {}
