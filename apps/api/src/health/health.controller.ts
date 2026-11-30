import { Controller, Get, HttpCode, HttpStatus, Res } from '@nestjs/common';
import { Response } from 'express';
import { HealthService } from './health.service';

@Controller()
export class HealthController {
  constructor(private readonly health: HealthService) {}

  @Get('healthz')
  @HttpCode(HttpStatus.OK)
  healthz() {
    return { ok: true, role: 'api' };
  }

  @Get('readyz')
  async readyz(@Res({ passthrough: true }) res: Response) {
    const ready = await this.health.checkDatabase();
    res.status(ready ? HttpStatus.OK : HttpStatus.SERVICE_UNAVAILABLE);
    return ready
      ? { ok: true, database: 'ready' }
      : { ok: false, database: 'unavailable' };
  }
}
