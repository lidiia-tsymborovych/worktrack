import { Logger, ServiceUnavailableException } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { HealthController } from './health.controller';

const DB_ERROR = 'password authentication failed for user "worktrack_owner"';

describe('HealthController', () => {
  afterEach(() => jest.restoreAllMocks());

  it('answers 503 without the database error, which goes to the log only', async () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    const dataSource = {
      query: jest.fn().mockRejectedValue(new Error(DB_ERROR)),
    } as unknown as DataSource;

    const answer = await new HealthController(dataSource)
      .check()
      .catch((error: unknown) => error);

    expect(answer).toBeInstanceOf(ServiceUnavailableException);
    expect(
      JSON.stringify((answer as ServiceUnavailableException).getResponse()),
    ).not.toContain(DB_ERROR);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(DB_ERROR));
  });
});
