import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { DataSource } from 'typeorm';

import { Public } from 'src/lib/decorators';

/**
 * Whether the app and its database answer. The frontend asks it to tell a
 * backend that is waking up or down from a real error; an uptime pinger can
 * use it too. Not rate limited: the browser sends the session cookies, and a
 * session at its limit would otherwise read as a backend that is down.
 */
@Controller('health')
export class HealthController {
  constructor(private readonly dataSource: DataSource) {}

  @Public()
  @SkipThrottle()
  @Get()
  async check(): Promise<void> {
    try {
      await this.dataSource.query('SELECT 1');
    } catch {
      throw new ServiceUnavailableException('The database is not answering');
    }
  }
}
