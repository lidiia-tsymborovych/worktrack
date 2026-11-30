import {
  Controller,
  Get,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { DataSource } from 'typeorm';

import { Public } from 'src/lib/decorators';

/**
 * Whether the app and its database answer. The frontend asks it to tell a
 * backend that is waking up or down from a real error; an uptime pinger can
 * use it too. It keeps the usual rate limit, since every call takes a
 * database connection.
 */
@Controller('health')
export class HealthController {
  private readonly logger = new Logger(HealthController.name);

  constructor(private readonly dataSource: DataSource) {}

  @Public()
  @Get()
  async check(): Promise<void> {
    try {
      await this.dataSource.query('SELECT 1');
    } catch (err) {
      // The cause stays in the log; the caller only learns the database is down.
      this.logger.warn(
        `Database not answering: ${err instanceof Error ? err.message : String(err)}`,
      );
      throw new ServiceUnavailableException('The database is not answering');
    }
  }
}
