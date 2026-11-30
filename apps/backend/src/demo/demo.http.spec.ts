import 'src/lib/testing/app-env';
import 'reflect-metadata';
import type { AddressInfo } from 'node:net';
import { NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestExpressApplication } from '@nestjs/platform-express';
import { DataSource, In, IsNull, MoreThan, Not } from 'typeorm';

import {
  DEMOS_PER_CLIENT_PER_HOUR,
  HOUR_MS,
} from 'src/auth/rate-limit/rate-limit.decorators';
import { SessionService } from 'src/auth/services/session.service';
import { CookieService } from 'src/auth/services/cookie.service';
import { Company } from 'src/companies/entities/company.entity';
import { createApp } from 'src/create-app';
import { MailService } from 'src/mail/mail.service';
import { PasswordResetToken } from 'src/auth/entities/password-reset-token.entity';
import { Project } from 'src/projects/entities/project.entity';
import { TimeLog } from 'src/time-logs/entities/time-log.entity';
import { User } from 'src/users/entities/user.entity';
import { UserRole, UserStatus } from 'src/users/enums/user-role.enum';

import { DemoController } from './demo.controller';
import { DEMO_BUSY, DemoService, MAX_LIVE_DEMOS } from './demo.service';

/**
 * The demo over HTTP, against the development database (`make test`). Every
 * company made here is deleted afterwards.
 */

const RUN = Date.now();
const APP_START_TIMEOUT_MS = 30_000;
const DEMO_BUILD_TIMEOUT_MS = 60_000;
const DAY_MS = 24 * HOUR_MS;

const startApp = async () => {
  // Read as the app starts; `app-env` turns it off for every other spec.
  process.env.DEMO_ENABLED = 'true';
  const app = await createApp({ logger: ['error'] });
  await app.listen(0);
  const { port } = app.getHttpServer().address() as AddressInfo;

  return { app, baseUrl: `http://127.0.0.1:${port}` };
};

const sessionCookie = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(';')[0])
    .join('; ');

describe('the demo', () => {
  let app: NestExpressApplication;
  let baseUrl: string;
  let dataSource: DataSource;
  let demoId: string;
  let ownerCookie: string;
  let ownerEmail: string;
  const companiesMade: string[] = [];

  const call = (
    method: string,
    path: string,
    { cookie, body }: { cookie?: string; body?: unknown } = {},
  ) =>
    fetch(`${baseUrl}${path}`, {
      method,
      redirect: 'manual',
      headers: {
        ...(cookie ? { cookie } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });

  const me = async (cookie: string) =>
    (await (await call('GET', '/users/me', { cookie })).json()) as {
      role: UserRole;
      firstName: string;
      email: string;
      demoExpiresAt: string | null;
    };

  beforeAll(async () => {
    ({ app, baseUrl } = await startApp());
    dataSource = app.get(DataSource);
  }, APP_START_TIMEOUT_MS);

  afterAll(async () => {
    if (!app) return;
    // Expired now, so the clean-up takes them with everything in them.
    await dataSource
      .getRepository(Company)
      .update(
        { id: In(companiesMade), demoExpiresAt: Not(IsNull()) },
        { demoExpiresAt: new Date(Date.now() - HOUR_MS) },
      );
    await dataSource.transaction((manager) =>
      app.get(DemoService).deleteExpired(manager),
    );
    await dataSource
      .getRepository(Company)
      .delete({ id: In(companiesMade), demoExpiresAt: IsNull() });
    await app.close();
  });

  it(
    'builds a company of its own and signs the visitor in as its owner',
    async () => {
      const response = await call('POST', '/demo', { body: {} });
      expect(response.status).toBe(201);
      ownerCookie = sessionCookie(response);

      const owner = await me(ownerCookie);
      ownerEmail = owner.email;
      const company = await dataSource
        .getRepository(Company)
        .findOneByOrFail({ users: { email: ownerEmail } });
      demoId = company.id;
      companiesMade.push(demoId);

      expect(owner).toMatchObject({
        role: UserRole.OWNER,
        firstName: 'Rebecca',
      });
      expect(owner.email).toMatch(
        /^owner@[0-9a-f]{12}\.demo\.worktrack\.test$/,
      );
      expect(
        new Date(owner.demoExpiresAt!).getTime() - Date.now(),
      ).toBeGreaterThan(DAY_MS - HOUR_MS);

      // Its people are on its own domain, with no password.
      const people = await dataSource.getRepository(User).find({
        where: { companyId: demoId },
        select: {
          email: true,
          passwordHash: true,
        },
      });
      const domain = ownerEmail.split('@')[1];
      expect(people.length).toBeGreaterThan(20);
      expect(people.every(({ email }) => email.endsWith(`@${domain}`))).toBe(
        true,
      );
      expect(people.every(({ passwordHash }) => passwordHash === null)).toBe(
        true,
      );

      // Its history is its people's, kept in it alone.
      const ids = (
        await dataSource.getRepository(User).findBy({ companyId: demoId })
      ).map(({ id }) => id);
      const timeLogs = dataSource.getRepository(TimeLog);
      expect(await timeLogs.countBy({ companyId: demoId })).toBeGreaterThan(0);
      expect(
        await timeLogs.countBy({ companyId: demoId, userId: Not(In(ids)) }),
      ).toBe(0);
      expect(
        await timeLogs.countBy({ companyId: Not(demoId), userId: In(ids) }),
      ).toBe(0);
    },
    DEMO_BUILD_TIMEOUT_MS,
  );

  it('refuses a form, which a page on another site could post', async () => {
    // Other specs make companies too, but never demo ones.
    const demos = () =>
      dataSource
        .getRepository(Company)
        .countBy({ demoExpiresAt: Not(IsNull()) });
    const demosBefore = await demos();

    const response = await fetch(`${baseUrl}/demo`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: '',
    });

    expect(response.status).toBe(415);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(await demos()).toBe(demosBefore);
  });

  it('lets no demo person sign in with a password', async () => {
    for (const password of ['Password123!', 'Any-password-1', '']) {
      const response = await call('POST', '/auth/signin', {
        body: { email: ownerEmail, password },
      });

      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(response.headers.getSetCookie()).toEqual([]);
    }
  });

  it('refuses what a demo must not do: invite, set a password, link Google', async () => {
    const answers = await Promise.all([
      call('POST', '/invitations', {
        cookie: ownerCookie,
        body: { email: `someone-${RUN}@example.com`, role: UserRole.EMPLOYEE },
      }),
      call('PATCH', '/auth/password', {
        cookie: ownerCookie,
        body: { newPassword: 'Correct-Horse-1' },
      }),
      call('GET', '/auth/google/link', { cookie: ownerCookie }),
    ]);

    expect(answers.map(({ status }) => status)).toEqual([403, 403, 403]);
    expect(
      await dataSource
        .getRepository(User)
        .countBy({ companyId: demoId, passwordHash: Not(IsNull()) }),
    ).toBe(0);
  });

  it('sends no reset email to a demo address and makes no reset link', async () => {
    const send = jest.spyOn(app.get(MailService), 'sendPasswordResetEmail');

    const response = await call('POST', '/auth/forgot-password', {
      body: { email: ownerEmail },
    });

    expect(response.ok).toBe(true);
    expect(send).not.toHaveBeenCalled();
    const ids = (
      await dataSource.getRepository(User).findBy({ companyId: demoId })
    ).map(({ id }) => id);
    expect(
      await dataSource
        .getRepository(PasswordResetToken)
        .countBy({ userId: In(ids) }),
    ).toBe(0);
    send.mockRestore();
  });

  it('switches the visitor to the manager and the employee, ending the old session', async () => {
    const asManager = await call('POST', '/demo/view-as', {
      cookie: ownerCookie,
      body: { role: UserRole.MANAGER },
    });
    const managerCookie = sessionCookie(asManager);

    expect(await me(managerCookie)).toMatchObject({
      role: UserRole.MANAGER,
      firstName: 'Sarah',
    });
    expect(
      (await call('GET', '/users/me', { cookie: ownerCookie })).status,
    ).toBe(401);

    const asEmployee = await call('POST', '/demo/view-as', {
      cookie: managerCookie,
      body: { role: UserRole.EMPLOYEE },
    });
    expect(await me(sessionCookie(asEmployee))).toMatchObject({
      role: UserRole.EMPLOYEE,
      firstName: 'John',
    });
  });

  it('refuses to switch people outside a demo company', async () => {
    const company = await dataSource
      .getRepository(Company)
      .save({ companyName: `Not a demo ${RUN}`, slug: `not-a-demo-${RUN}` });
    companiesMade.push(company.id);
    const owner = await dataSource.getRepository(User).save({
      companyId: company.id,
      role: UserRole.OWNER,
      firstName: 'Olivia',
      lastName: 'Bennett',
      email: `owner-${RUN}@not-a-demo.test`,
      passwordHash: null,
      status: UserStatus.ACTIVE,
    });
    const { access_token } = await app.get(SessionService).createSession(owner);

    const response = await call('POST', '/demo/view-as', {
      cookie: `access_token=${access_token}`,
      body: { role: UserRole.MANAGER },
    });

    expect(response.status).toBe(403);
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  it('deletes only the demo companies past their time', async () => {
    const companies = dataSource.getRepository(Company);
    const expired = await companies.save({
      companyName: `Expired demo ${RUN}`,
      slug: `expired-demo-${RUN}`,
      demoExpiresAt: new Date(Date.now() - HOUR_MS),
    });
    // Old, but no demo: it has no expiry at all.
    const regular = await companies.save({
      companyName: `Old company ${RUN}`,
      slug: `old-company-${RUN}`,
      createdAt: new Date('2020-01-01T00:00:00Z'),
    });
    companiesMade.push(expired.id, regular.id);

    // A project member, which the database won't let the users' cascade pass.
    const member = await dataSource.getRepository(User).save({
      companyId: expired.id,
      role: UserRole.EMPLOYEE,
      firstName: 'Mark',
      lastName: 'Ellis',
      email: `member-${RUN}@expired-demo.test`,
      status: UserStatus.ACTIVE,
    });
    await dataSource.getRepository(Project).save({
      companyId: expired.id,
      name: 'Expiring project',
      users: [member],
    });

    await dataSource.transaction((manager) =>
      app.get(DemoService).deleteExpired(manager),
    );

    expect(await companies.existsBy({ id: expired.id })).toBe(false);
    expect(
      await dataSource.getRepository(User).existsBy({ id: member.id }),
    ).toBe(false);
    expect(await companies.existsBy({ id: regular.id })).toBe(true);
    expect(await companies.existsBy({ id: demoId })).toBe(true);
  });
});

describe('the demo limits', () => {
  let app: NestExpressApplication;
  let baseUrl: string;
  let fillers: string[] = [];

  beforeAll(async () => {
    ({ app, baseUrl } = await startApp());
  }, APP_START_TIMEOUT_MS);

  afterAll(async () => {
    if (!app) return;
    await app
      .get(DataSource)
      .getRepository(Company)
      .delete({ id: In(fillers) });
    await app.close();
  });

  it(`stops at ${MAX_LIVE_DEMOS} live demos, and at ${DEMOS_PER_CLIENT_PER_HOUR} tries an hour from one address`, async () => {
    const companies = app.get(DataSource).getRepository(Company);
    const live = await companies.countBy({
      demoExpiresAt: MoreThan(new Date()),
    });
    const saved = await companies.save(
      Array.from({ length: Math.max(0, MAX_LIVE_DEMOS - live) }, (_, i) => ({
        companyName: `Filler demo ${RUN}-${i}`,
        slug: `filler-demo-${RUN}-${i}`,
        demoExpiresAt: new Date(Date.now() + HOUR_MS),
      })),
    );
    fillers = saved.map(({ id }) => id);

    const answers: { status: number; message: string }[] = [];
    for (let i = 0; i <= DEMOS_PER_CLIENT_PER_HOUR; i++) {
      const response = await fetch(`${baseUrl}/demo`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
      });
      const { message } = (await response.json()) as { message: string };
      answers.push({ status: response.status, message });
    }

    expect(answers.map(({ status }) => status)).toEqual([
      ...Array<number>(DEMOS_PER_CLIENT_PER_HOUR).fill(503),
      429,
    ]);
    expect(answers[0].message).toBe(DEMO_BUSY);
  });
});

describe('the demo, switched off', () => {
  it('is not there at all', async () => {
    const controller = new DemoController(
      {} as DemoService,
      {} as CookieService,
      { get: () => false } as unknown as ConfigService,
    );

    await expect(
      controller.create(
        { headers: { 'content-type': 'application/json' } } as never,
        { ip: '127.0.0.1', userAgent: 'test' },
        {} as never,
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});
