import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  DataSource,
  EntityManager,
  ObjectLiteral,
  Repository,
  SelectQueryBuilder,
} from 'typeorm';

import { TimeLog } from './entities/time-log.entity';
import { ProjectActivity } from 'src/projects/entities/project-activity.entity';
import {
  TeamVisibilityService,
  VisibleUser,
} from 'src/teams/team-visibility.service';
import { ProjectStatus } from 'src/projects/enums/project-status.enum';
import { ActivityStatus } from 'src/activities/enums/activity-status.enum';
import { lockUser } from 'src/users/lock-user.util';
import { PeriodLocksService } from 'src/reporting/period-locks.service';
import { assertDateRange, MAX_RANGE_DAYS } from 'src/reporting/date-range.util';
import {
  TimeLogPayload,
  UpdateTimeLogPayload,
} from './dtos/time-log-payload.dto';
import { TimeLogsQuery } from './dtos/time-logs-query.dto';
import { TeamSummaryQuery } from './dtos/team-summary-query.dto';
import {
  ExpectedDay,
  ExpectedHoursService,
} from 'src/capacity/expected-hours.service';
import { CapacityService } from 'src/capacity/capacity.service';
import {
  ClosedSpell,
  TeamMove,
  closedSpellsIn,
} from 'src/teams/days-in-view.util';
import { findCompanyToday } from 'src/companies/company-today.util';
import type { AuthUser } from 'src/auth/auth-strategies/types';
import { isWorkingDay, weekendWorkHint } from 'src/capacity/working-days.util';
import { MINUTES_PER_DAY } from 'src/lib/consts';
import { formatDay } from 'src/lib/utils/format-day.util';
import { pageOffset } from 'src/lib/dtos/pagination-query.dto';

interface DailyMinutesRaw {
  userId: string;
  date: string;
  minutes: string | number | null;
  billableMinutes: string | number | null;
}

export interface TeamSummaryDay {
  date: string;
  minutes: number;
  billableMinutes: number;
  nonBillableMinutes: number;
  /** Only with `includeEntries`. */
  entries?: TimeLog[];
}

export interface TeamSummaryRow {
  user: VisibleUser;
  minutes: number;
  billableMinutes: number;
  nonBillableMinutes: number;
  expectedMinutes: number;
  expectedToDateMinutes: number;
  /** Every date in the range, so a grid can tell a day over the person's hours. */
  expectedByDate: ExpectedDay[];
  /**
   * The days the viewer can't touch in this row, as the API refuses them:
   * outside the team in view, or when the person wasn't employed.
   */
  closedSpells: ClosedSpell[];
  /** Where the row's days start or stop belonging to the view. */
  moves: TeamMove[];
  /**
   * Only under a project filter: false for someone removed from the project
   * who is listed for their time on it.
   */
  isOnProject?: boolean;
  days: TeamSummaryDay[];
}

export interface TeamSummary {
  dateFrom: string;
  dateTo: string;
  minutes: number;
  billableMinutes: number;
  nonBillableMinutes: number;
  rows: TeamSummaryRow[];
}

const dayKey = (userId: string, date: string) => `${userId}:${date}`;

/** A grid shows a few weeks of entries; a longer range only needs the totals. */
const MAX_ENTRIES_RANGE_DAYS = 31;

@Injectable()
export class TimeLogsService {
  constructor(
    @InjectRepository(TimeLog)
    private readonly repo: Repository<TimeLog>,
    @InjectRepository(ProjectActivity)
    private readonly projectActivityRepo: Repository<ProjectActivity>,
    private readonly periodLocks: PeriodLocksService,
    private readonly teamVisibility: TeamVisibilityService,
    private readonly expectedHours: ExpectedHoursService,
    private readonly capacity: CapacityService,
    private readonly dataSource: DataSource,
  ) {}

  private buildBaseQuery(): SelectQueryBuilder<TimeLog> {
    return this.repo
      .createQueryBuilder('t')
      .leftJoinAndSelect('t.projectActivity', 'projectActivity')
      .leftJoinAndSelect('projectActivity.project', 'project')
      .leftJoinAndSelect('projectActivity.activity', 'activity')
      .leftJoinAndSelect('activity.category', 'category')
      .leftJoin('t.createdBy', 'createdBy')
      .addSelect(['createdBy.id', 'createdBy.firstName', 'createdBy.lastName'])
      .leftJoin('t.updatedBy', 'updatedBy')
      .addSelect(['updatedBy.id', 'updatedBy.firstName', 'updatedBy.lastName']);
  }

  /**
   * Tenant isolation: every query is scoped to the caller's company.
   */
  private applyTenantFilter(
    qb: SelectQueryBuilder<TimeLog>,
    companyId: string,
  ): void {
    qb.andWhere('t.company_id = :companyId', { companyId });
  }

  private applyVisibilityFilter(
    qb: SelectQueryBuilder<TimeLog>,
    user: AuthUser,
  ): void {
    this.applyTenantFilter(qb, user.companyId);
    this.teamVisibility.applyUserVisibility(qb, 't.user_id', user, {
      includeSelf: true,
      onDays: { startColumn: 't.date' },
    });
  }

  // ==========================================
  // READ
  // ==========================================

  async list(
    query: TimeLogsQuery,
    user: AuthUser,
  ): Promise<{ results: TimeLog[]; count: number }> {
    if (query.dateFrom && query.dateTo && query.dateFrom > query.dateTo) {
      throw new BadRequestException('dateFrom cannot be after dateTo');
    }

    const qb = this.buildBaseQuery();
    this.applyVisibilityFilter(qb, user);

    if (query.userId) {
      await this.assertUserVisible(query.userId, user);
      qb.andWhere('t.user_id = :userId', { userId: query.userId });
    }

    if (query.projectId) {
      qb.andWhere('project.id = :projectId', { projectId: query.projectId });
    }

    if (query.date) {
      qb.andWhere('t.date = :date', { date: query.date });
    } else {
      if (query.dateFrom) {
        qb.andWhere('t.date >= :from', { from: query.dateFrom });
      }
      if (query.dateTo) {
        qb.andWhere('t.date <= :to', { to: query.dateTo });
      }
    }

    const [results, count] = await qb
      .orderBy('t.date', 'DESC')
      .addOrderBy('t.createdAt', 'DESC')
      .addOrderBy('t.id', 'DESC')
      .skip(pageOffset(query))
      .take(query.pageSize)
      .getManyAndCount();

    return { results, count };
  }

  async getById(id: string, user: AuthUser): Promise<TimeLog> {
    const qb = this.buildBaseQuery().where('t.id = :id', { id });
    this.applyVisibilityFilter(qb, user);

    const log = await qb.getOne();
    if (!log) throw new NotFoundException('TimeLog not found');
    return log;
  }

  /**
   * One row per user the caller may see, with a per-day breakdown and the
   * billable split. Summing happens in the database, not in the browser.
   */
  async getTeamSummary(
    query: TeamSummaryQuery,
    user: AuthUser,
  ): Promise<TeamSummary> {
    // Entries are listed one by one for a grid, so a range with them is bounded.
    const maxDays = query.includeEntries
      ? MAX_ENTRIES_RANGE_DAYS
      : MAX_RANGE_DAYS;
    assertDateRange(query.dateFrom, query.dateTo, maxDays);

    const [dailyTotals, entriesByDay] = await Promise.all([
      this.aggregateDailyMinutes(query, user),
      query.includeEntries ? this.findEntriesByDay(query, user) : undefined,
    ]);

    const loggedUserIds = [...new Set(dailyTotals.map((row) => row.userId))];
    // A leaver stays on the grid for every range they still had days in, so
    // their last weeks can be corrected whether or not they logged anything.
    const { timezone } = await this.capacity.calendarFor(user.companyId);
    const users = await this.teamVisibility.findVisibleUsers(
      user,
      {
        teamId: query.teamId,
        projectId: query.projectId,
        userId: query.userId,
        includeUserIds: loggedUserIds,
        stillEmployedOn: query.dateFrom,
        during: { from: query.dateFrom, to: query.dateTo },
      },
      { includeSelf: true },
    );

    const userIds = users.map((summaryUser) => summaryUser.id);
    const range = { from: query.dateFrom, to: query.dateTo };
    // A row holds only the days the view does: a manager's teams', or the
    // filtered team's. Nothing is expected of the rest.
    const inView = await this.teamVisibility.daysInView(
      user,
      userIds,
      range,
      query.teamId,
    );
    const outside = new Map(
      [...inView].map(([id, days]) => [id, days.outside]),
    );
    const [expected, activeDates, projectMemberIds] = await Promise.all([
      this.expectedHours.expectedFor(
        user.companyId,
        userIds,
        query.dateFrom,
        query.dateTo,
        outside,
      ),
      this.capacity.activeDatesFor(user.companyId, userIds, timezone),
      query.projectId
        ? this.findProjectMemberIds(query.projectId, userIds)
        : undefined,
    ]);

    const rows = new Map<string, TeamSummaryRow>(
      users.map((summaryUser) => [
        summaryUser.id,
        {
          user: summaryUser,
          minutes: 0,
          billableMinutes: 0,
          nonBillableMinutes: 0,
          expectedMinutes: expected.get(summaryUser.id)?.total ?? 0,
          expectedToDateMinutes: expected.get(summaryUser.id)?.toDate ?? 0,
          expectedByDate: expected.get(summaryUser.id)?.byDate ?? [],
          closedSpells: closedSpellsIn(
            range,
            inView.get(summaryUser.id)!.outside,
            activeDates.get(summaryUser.id)?.inactiveSpells ?? [],
          ),
          moves: inView.get(summaryUser.id)!.moves,
          isOnProject: projectMemberIds?.has(summaryUser.id),
          days: [],
        },
      ]),
    );

    for (const raw of dailyTotals) {
      const row = rows.get(raw.userId);
      if (!row) continue;

      const minutes = Number(raw.minutes) || 0;
      const billableMinutes = Number(raw.billableMinutes) || 0;
      const nonBillableMinutes = minutes - billableMinutes;

      const day: TeamSummaryDay = {
        date: raw.date,
        minutes,
        billableMinutes,
        nonBillableMinutes,
      };
      if (entriesByDay) {
        day.entries = entriesByDay.get(dayKey(raw.userId, raw.date)) ?? [];
      }
      row.days.push(day);

      row.minutes += minutes;
      row.billableMinutes += billableMinutes;
      row.nonBillableMinutes += nonBillableMinutes;
    }

    const results = [...rows.values()];

    return {
      dateFrom: query.dateFrom,
      dateTo: query.dateTo,
      minutes: results.reduce((total, row) => total + row.minutes, 0),
      billableMinutes: results.reduce(
        (total, row) => total + row.billableMinutes,
        0,
      ),
      nonBillableMinutes: results.reduce(
        (total, row) => total + row.nonBillableMinutes,
        0,
      ),
      rows: results,
    };
  }

  // ==========================================
  // WRITE
  // ==========================================

  async create(payload: TimeLogPayload, user: AuthUser): Promise<TimeLog> {
    const ownerId = payload.userId ?? user.id;
    await this.assertCanWriteFor(ownerId, user, payload.date);

    const saved = await this.dataSource.transaction(async (manager) => {
      await lockUser(manager, ownerId, user.companyId);
      await this.assertDateNotLocked(manager, user.companyId, payload.date);
      await this.assertNotFuture(manager, user.companyId, payload.date);
      await this.capacity.assertEmployedOn(
        manager,
        user.companyId,
        ownerId,
        payload.date,
      );

      const projectActivity = await this.resolveProjectActivity(
        payload.projectActivityId,
        ownerId,
        user,
        manager,
      );

      await this.assertNotAbsent(
        manager,
        ownerId,
        user.companyId,
        payload.date,
      );

      await this.assertDailyLimit(
        manager,
        ownerId,
        user.companyId,
        payload.date,
        payload.minutes,
      );

      // Work on an internal project starts non-billable; client work starts
      // from the activity's default. Either can be switched explicitly (D2).
      const isClientWork = Boolean(projectActivity.project.clientName);
      const finalIsBillable =
        payload.isBillable ??
        (isClientWork && projectActivity.activity.defaultBillable);

      const entity = manager.create(TimeLog, {
        companyId: user.companyId,
        userId: ownerId,
        projectActivity,
        isBillable: finalIsBillable,
        minutes: payload.minutes,
        note: payload.note,
        date: payload.date,
        createdById: user.id,
      });

      return manager.save(entity);
    });

    return this.getById(saved.id, user);
  }

  async update(
    id: string,
    payload: UpdateTimeLogPayload,
    user: AuthUser,
  ): Promise<TimeLog> {
    const ownerId = await this.resolveWritableOwner(id, user, payload.date);

    await this.dataSource.transaction(async (manager) => {
      await lockUser(manager, ownerId, user.companyId);

      const log = await this.getLogForUpdate(id, user.companyId, manager);

      await this.assertDateNotLocked(manager, user.companyId, log.date);
      await this.assertNotFuture(
        manager,
        user.companyId,
        payload.date ?? log.date,
      );
      if (payload.date && payload.date !== log.date) {
        await this.assertDateNotLocked(manager, user.companyId, payload.date);
        await this.capacity.assertEmployedOn(
          manager,
          user.companyId,
          ownerId,
          payload.date,
        );
        await this.assertNotAbsent(
          manager,
          ownerId,
          user.companyId,
          payload.date,
        );
      }

      // Availability is checked only for a new activity, so an entry on an
      // archived project or one the person has left can still be corrected.
      if (
        payload.projectActivityId !== undefined &&
        payload.projectActivityId !== log.projectActivityId
      ) {
        log.projectActivity = await this.resolveProjectActivity(
          payload.projectActivityId,
          ownerId,
          user,
          manager,
        );
      }

      if (payload.minutes !== undefined) log.minutes = payload.minutes;
      if (payload.isBillable !== undefined) log.isBillable = payload.isBillable;
      if (payload.note !== undefined) log.note = payload.note;
      if (payload.date !== undefined) log.date = payload.date;
      log.updatedById = user.id;

      await this.assertDailyLimit(
        manager,
        ownerId,
        user.companyId,
        log.date,
        log.minutes,
        id,
      );

      await manager.save(TimeLog, log);
    });

    // Read back as a list reads it, so a saved entry and a loaded one have the
    // same fields, its activity and who changed it included.
    return this.getById(id, user);
  }

  async delete(id: string, user: AuthUser): Promise<{ success: boolean }> {
    const ownerId = await this.resolveWritableOwner(id, user);

    await this.dataSource.transaction(async (manager) => {
      await lockUser(manager, ownerId, user.companyId);
      const log = await this.getLogForUpdate(id, user.companyId, manager);

      await this.assertDateNotLocked(manager, user.companyId, log.date);

      await manager.remove(TimeLog, log);
    });

    return { success: true };
  }

  // ==========================================
  // HELPER METHODS
  // ==========================================

  /**
   * The filters the summary's totals and its entries share, so the minutes of
   * a day always equal the sum of its entries.
   */
  private applyTeamSummaryFilters<T extends ObjectLiteral>(
    qb: SelectQueryBuilder<T>,
    query: TeamSummaryQuery,
    user: AuthUser,
  ): void {
    qb.andWhere('t.company_id = :companyId', {
      companyId: user.companyId,
    }).andWhere('t.date BETWEEN :dateFrom AND :dateTo', {
      dateFrom: query.dateFrom,
      dateTo: query.dateTo,
    });

    this.teamVisibility.applyUserVisibility(qb, 't.user_id', user, {
      includeSelf: true,
      onDays: { startColumn: 't.date' },
    });
    this.teamVisibility.applyTeamMembershipFilter(
      qb,
      't.user_id',
      query.teamId,
      user,
      { startColumn: 't.date' },
    );

    if (query.userId) {
      qb.andWhere('t.user_id = :userId', { userId: query.userId });
    }
  }

  /**
   * Minutes per user per day for the range, split by billability.
   */
  private async aggregateDailyMinutes(
    query: TeamSummaryQuery,
    user: AuthUser,
  ): Promise<DailyMinutesRaw[]> {
    const qb = this.dataSource
      .createQueryBuilder()
      .select('t.user_id', 'userId')
      .addSelect(`TO_CHAR(t.date, 'YYYY-MM-DD')`, 'date')
      .addSelect('SUM(t.minutes)', 'minutes')
      .addSelect(
        'SUM(CASE WHEN t.is_billable = true THEN t.minutes ELSE 0 END)',
        'billableMinutes',
      )
      .from('time_logs', 't');

    this.applyTeamSummaryFilters(qb, query, user);

    if (query.projectId) {
      qb.innerJoin(
        'project_activities',
        'pa',
        'pa.id = t.project_activity_id',
      ).andWhere('pa.project_id = :projectId', { projectId: query.projectId });
    }

    return qb
      .groupBy('t.user_id')
      .addGroupBy('t.date')
      .orderBy('t.date', 'ASC')
      .getRawMany<DailyMinutesRaw>();
  }

  /** The range's entries in creation order, grouped by person and day. */
  private async findEntriesByDay(
    query: TeamSummaryQuery,
    user: AuthUser,
  ): Promise<Map<string, TimeLog[]>> {
    const qb = this.buildBaseQuery();
    this.applyTeamSummaryFilters(qb, query, user);

    if (query.projectId) {
      qb.andWhere('project.id = :projectId', { projectId: query.projectId });
    }

    const entries = await qb
      .orderBy('t.createdAt', 'ASC')
      .addOrderBy('t.id', 'ASC')
      .getMany();

    const entriesByDay = new Map<string, TimeLog[]>();
    for (const entry of entries) {
      const key = dayKey(entry.userId, entry.date);
      const dayEntries = entriesByDay.get(key);
      if (dayEntries) dayEntries.push(entry);
      else entriesByDay.set(key, [entry]);
    }
    return entriesByDay;
  }

  /**
   * Verifies that the date is not part of a locked reporting period. Runs
   * inside the write's transaction, so a Close at the same moment waits for it.
   */
  private async assertDateNotLocked(
    manager: EntityManager,
    companyId: string,
    date: string,
  ): Promise<void> {
    await this.periodLocks.assertRangeOpen(
      manager,
      companyId,
      date,
      date,
      "time can't be logged or changed there",
    );
  }

  /**
   * A time log records work done (D6), so it can't be dated after the
   * company's today; an entry already in the future can only be moved back or
   * deleted. Absences are not bound by this.
   */
  private async assertNotFuture(
    manager: EntityManager,
    companyId: string,
    date: string,
  ): Promise<void> {
    const today = await findCompanyToday(manager, companyId);
    if (date > today) {
      throw new BadRequestException(
        `Time can't be logged for ${date}: that day hasn't happened yet.`,
      );
    }
  }

  /**
   * Who the entry belongs to, once the caller is allowed to write for them on
   * its day, and on the day it moves to. Read before the transaction so the
   * owner's row is the one locked, rather than the caller's.
   */
  private async resolveWritableOwner(
    id: string,
    user: AuthUser,
    newDate?: string,
  ): Promise<string> {
    // Read as the caller reads it, so an entry out of their reach is not
    // found rather than refused, and its id tells nothing.
    const log = await this.getById(id, user);

    await this.assertCanWriteFor(log.userId, user, log.date);
    if (newDate && newDate !== log.date) {
      await this.assertCanWriteFor(log.userId, user, newDate);
    }

    return log.userId;
  }

  private async getLogForUpdate(
    id: string,
    companyId: string,
    manager: EntityManager,
  ): Promise<TimeLog> {
    const log = await manager.findOne(TimeLog, {
      where: { id, companyId },
      lock: { mode: 'pessimistic_write' },
    });

    if (!log) throw new NotFoundException('TimeLog not found');
    return log;
  }

  /**
   * Validates that a ProjectActivity exists, belongs to the caller's company,
   * is assigned to the entry's owner, and is currently available for time logging.
   */
  private async resolveProjectActivity(
    projectActivityId: string,
    ownerId: string,
    user: AuthUser,
    manager?: EntityManager,
  ): Promise<ProjectActivity> {
    const repo = manager
      ? manager.getRepository(ProjectActivity)
      : this.projectActivityRepo;

    const pa = await repo.findOne({
      where: { id: projectActivityId },
      relations: {
        project: true,
        activity: true,
      },
    });

    if (!pa || pa.companyId !== user.companyId) {
      throw new NotFoundException('Project activity not found');
    }

    await this.assertProjectMembership(pa.projectId, ownerId, user, manager);

    if (
      !pa.isActive ||
      pa.project.status !== ProjectStatus.ACTIVE ||
      pa.activity.status !== ActivityStatus.ACTIVE
    ) {
      throw new BadRequestException(
        'Project activity is not available for time logging',
      );
    }

    return pa;
  }

  /** Of the given people, the ones on the project now. */
  private async findProjectMemberIds(
    projectId: string,
    userIds: string[],
  ): Promise<Set<string>> {
    if (!userIds.length) return new Set();

    const rows = await this.dataSource
      .createQueryBuilder()
      .select('pu.user_id', 'userId')
      .from('project_users', 'pu')
      .where('pu.project_id = :projectId', { projectId })
      .andWhere('pu.user_id IN (:...userIds)', { userIds })
      .getRawMany<{ userId: string }>();

    return new Set(rows.map((row) => row.userId));
  }

  private async assertProjectMembership(
    projectId: string,
    ownerId: string,
    user: AuthUser,
    manager?: EntityManager,
  ): Promise<void> {
    const runner = manager ?? this.dataSource;

    const isMember = await runner
      .createQueryBuilder()
      .select('1')
      .from('project_users', 'pu')
      .where('pu.project_id = :projectId', { projectId })
      .andWhere('pu.user_id = :ownerId', { ownerId })
      .getExists();

    if (!isMember) {
      throw new BadRequestException(
        ownerId === user.id
          ? 'You can only log time against projects you are assigned to'
          : 'That user is not assigned to this project',
      );
    }
  }

  /**
   * A day is either worked or absent, never both; a day partly absent still
   * takes time, past the absence too. Absences are read straight from their
   * table so the two services do not have to depend on each other.
   */
  private async assertNotAbsent(
    manager: EntityManager,
    userId: string,
    companyId: string,
    date: string,
  ): Promise<void> {
    const absence = await manager
      .createQueryBuilder()
      .select(`TO_CHAR(a.start_date, 'YYYY-MM-DD')`, 'startDate')
      .addSelect(`TO_CHAR(a.end_date, 'YYYY-MM-DD')`, 'endDate')
      .from('absences', 'a')
      .where('a.company_id = :companyId', { companyId })
      .andWhere('a.user_id = :userId', { userId })
      .andWhere(':date BETWEEN a.start_date AND a.end_date', { date })
      .andWhere('a.minutes IS NULL')
      .getRawOne<{ startDate: string; endDate: string }>();

    if (absence) {
      const weekendHint = isWorkingDay(date)
        ? ''
        : weekendWorkHint([date], absence.startDate, absence.endDate);
      throw new ConflictException(
        `${formatDay(date)} is covered by an absence, so time cannot be logged for it.${weekendHint}`,
      );
    }
  }

  private async assertDailyLimit(
    manager: EntityManager,
    userId: string,
    companyId: string,
    date: string,
    minutes: number,
    excludeId?: string,
  ): Promise<void> {
    const qb = manager
      .createQueryBuilder(TimeLog, 't')
      .select('COALESCE(SUM(t.minutes), 0)', 'total')
      .where('t.user_id = :userId', { userId })
      .andWhere('t.company_id = :companyId', { companyId })
      .andWhere('t.date = :date', { date });

    if (excludeId) {
      qb.andWhere('t.id != :excludeId', { excludeId });
    }

    const result = await qb.getRawOne<{ total: string | number }>();
    const total = Number(result?.total ?? 0);

    if (total + minutes > MINUTES_PER_DAY) {
      throw new BadRequestException(
        'Daily time limit exceeded (maximum 24 hours)',
      );
    }
  }

  /** Verifies the caller may filter by a specific user id. */
  private assertUserVisible(userId: string, user: AuthUser): Promise<void> {
    return this.teamVisibility.assertCanReadUser(userId, user, {
      action: 'view',
      subject: 'time logs',
    });
  }

  /**
   * Verifies the caller may write an entry belonging to someone else on the
   * given day. Write scope mirrors read scope, deactivated people included:
   * their last open month can still be corrected, on the days before they
   * left.
   */
  private assertCanWriteFor(
    ownerId: string,
    user: AuthUser,
    date: string,
  ): Promise<void> {
    return this.teamVisibility.assertCanWriteUser(
      ownerId,
      user,
      { action: 'change', subject: 'time logs' },
      { from: date, to: date },
    );
  }
}
