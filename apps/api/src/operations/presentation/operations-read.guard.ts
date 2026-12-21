import { CanActivate, Injectable } from '@nestjs/common';
import { ConfigService } from '@app/config';
import { OperationHistoryUnavailable } from '../application/operation-read.exceptions';

@Injectable()
export class OperationsReadGuard implements CanActivate {
  constructor(private readonly config: ConfigService) {}

  canActivate(): boolean {
    if (!this.config.operationsReadEnabled)
      throw new OperationHistoryUnavailable();
    return true;
  }
}
