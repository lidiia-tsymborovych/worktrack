import {
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { randomBytes } from 'node:crypto';
import { DataSource, EntityManager, LessThan, MoreThan } from 'typeorm';

import type { AuthContext } from 'src/auth/auth-strategies/types';
import { SessionService } from 'src/auth/services/session.service';
import { todayISODate } from 'src/capacity/working-days.util';
import { Company } from 'src/companies/entities/company.entity';
import type { SessionMetadata } from 'src/lib/types/session-metadata';
import { buildSeedData } from 'src/seed/seed-config';
import { seedActivities } from 'src/seed/seed-activities';
import { seedActivityCategories } from 'src/seed/seed-activity-categories';
import { seedCompanies } from 'src/seed/seed-companies';
import { seedReportHistory } from 'src/seed/seed-history';
import { seedProjectActivities } from 'src/seed/seed-project-activities';
import { seedProjects } from 'src/seed/seed-projects';
import { seedTeams } from 'src/seed/seed-teams';
import { seedUsers } from 'src/seed/seed-users';
import { User } from 'src/users/entities/user.entity';
import { UserRole } from 'src/users/enums/user-role.enum';

export const DEMO_LIFETIME_MS = 24 * 60 * 60_000;
export const MAX_LIVE_DEMOS = 30;
/** History for the current month and this many before it. */
const PAST_MONTHS = 3;
const DEMO_COMPANY_NAME = 'WorkTrack Demo';
/** `.test` never delivers mail, so no demo address belongs to anyone. */
const DEMO_EMAIL_DOMAIN = 'demo.worktrack.test';

export const DEMO_BUSY =
  'The demo is busy right now. Try again in a little while.';

/** Whom "View as" signs in as: Rebecca, Sarah and John in the seed's story. */
const PERSONA_LOCAL_PARTS: Record<UserRole, string> = {
  [UserRole.OWNER]: 'owner',
  [UserRole.MANAGER]: 'manager',
  [UserRole.EMPLOYEE]: 'developer',
};

/** The first day of the month `PAST_MONTHS` before `today`'s. */
export const demoHistoryStart = (today: string): string => {
  const [year, month] = today.split('-').map(Number);

  return new Date(Date.UTC(year, month - 1 - PAST_MONTHS, 1))
    .toISOString()
    .slice(0, 10);
};

type SessionTokens = { access_token: string; refresh_token: string };

/**
 * Demo companies: the seed's company, built for today for each visitor who
 * asks, with no passwords, and deleted a day later.
 */
@Injectable()
export class DemoService {
  private readonly logger = new Logger(DemoService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly sessionService: SessionService,
  ) {}

  /** A new demo company, and a session for its owner. */
  async create(metadata: SessionMetadata): Promise<SessionTokens> {
    return this.dataSource.transaction(async (manager) => {
      // One demo at a time, so two visitors can't both take the last place.
      await manager.query(
        `SELECT pg_advisory_xact_lock(hashtext('worktrack-demo'))`,
      );
      await this.deleteExpired(manager);

      const live = await manager
        .getRepository(Company)
        .countBy({ demoExpiresAt: MoreThan(new Date()) });

      if (live >= MAX_LIVE_DEMOS) {
        throw new ServiceUnavailableException(DEMO_BUSY);
      }

      const key = randomBytes(6).toString('hex');
      const emailDomain = `${key}.${DEMO_EMAIL_DOMAIN}`;
      const today = todayISODate('UTC');

      const seed = buildSeedData({
        today,
        historyStart: demoHistoryStart(today),
        includeTestCases: false,
        emailDomain,
        ownerEmail: `${PERSONA_LOCAL_PARTS[UserRole.OWNER]}@${emailDomain}`,
        company: { companyName: DEMO_COMPANY_NAME, slug: `demo-${key}` },
      });

      const companyId = await seedCompanies(manager, seed);
      await manager.update(Company, companyId, {
        demoExpiresAt: new Date(Date.now() + DEMO_LIFETIME_MS),
      });

      // No password: a demo account is reached through the demo only.
      await seedUsers(manager, companyId, seed, null);
      await seedActivityCategories(manager, companyId, seed);
      await seedActivities(manager, companyId, seed);
      await seedProjects(manager, companyId, seed);
      await seedProjectActivities(manager, companyId, seed);
      await seedTeams(manager, companyId, seed);
      await seedReportHistory(manager, companyId, seed);

      const owner = await manager
        .getRepository(User)
        .findOneByOrFail({ companyId, email: seed.ownerEmail });

      return this.sessionService.createSession(owner, metadata, manager);
    });
  }

  /** Moves a demo session to the company's owner, manager or employee. */
  async viewAs(
    auth: AuthContext,
    role: UserRole,
    metadata: SessionMetadata,
  ): Promise<SessionTokens> {
    const { companyId, email } = auth.user;

    const isDemo = await this.dataSource
      .getRepository(Company)
      .existsBy({ id: companyId, demoExpiresAt: MoreThan(new Date()) });

    if (!isDemo) {
      throw new ForbiddenException('Only a demo company can switch people.');
    }

    // Everyone in a demo company shares its email domain.
    const domain = email.slice(email.indexOf('@') + 1);
    const person = await this.dataSource.getRepository(User).findOneBy({
      companyId,
      email: `${PERSONA_LOCAL_PARTS[role]}@${domain}`,
    });

    if (!person) {
      throw new NotFoundException('That person is not in this demo.');
    }

    const tokens = await this.sessionService.createSession(person, metadata);
    await this.sessionService.delete(auth.sessionId);

    return tokens;
  }

  @Cron('0 30 3 * * *')
  async handleCron(): Promise<void> {
    const deleted = await this.dataSource.transaction((manager) =>
      this.deleteExpired(manager),
    );

    if (deleted) this.logger.log(`Deleted ${deleted} expired demo companies.`);
  }

  /** Deletes the demo companies past their time, with everything in them. */
  async deleteExpired(manager: EntityManager): Promise<number> {
    // `<` never matches NULL, so a company that isn't a demo is never chosen.
    const expired = await manager.getRepository(Company).find({
      select: { id: true },
      where: { demoExpiresAt: LessThan(new Date()) },
      withDeleted: true,
    });

    if (!expired.length) return 0;

    const ids = expired.map(({ id }) => id);

    // A project member points at the user with NO ACTION, so the members go
    // before the company's cascade reaches the users.
    await manager.query(
      `DELETE FROM project_users pu USING projects p
       WHERE pu.project_id = p.id AND p.company_id = ANY($1)`,
      [ids],
    );
    await manager
      .createQueryBuilder()
      .delete()
      .from(Company)
      .where('id IN (:...ids)', { ids })
      .andWhere('demo_expires_at IS NOT NULL')
      .execute();

    return ids.length;
  }
}
