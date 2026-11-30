import {
  BadRequestException,
  ConflictException,
  Injectable,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  EntityManager,
  In,
  ObjectLiteral,
  Repository,
  SelectQueryBuilder,
} from 'typeorm';

import { isDatabaseConflictError } from 'src/lib/utils/is-db-conflict-error';
import { Company } from 'src/companies/entities/company.entity';
import { findCompanyToday } from 'src/companies/company-today.util';
import { ReportingPeriod } from './entities/reporting-period.entity';
import { PeriodLocksService } from './period-locks.service';
import { ReportingPeriodStatus } from './enums/reporting-period-status.enum';
import { ReportingMonthState } from './enums/reporting-month-state.enum';
import {
  addMonths,
  editableUntil,
  firstDayOfMonth,
  isAutoLocked,
  lastDayOfMonth,
  monthsBetween,
  toMonthKey,
} from './reporting-months.util';
import { assertDateRange, lastCountedDay } from './date-range.util';
import { AuthUser } from 'src/auth/auth-strategies/types';
import { ReportingPeriodsQuery } from './dtos/reporting-month.dto';
import { HoursReportQuery } from './dtos/hours-report-query.dto';
import { HoursReportGroupBy } from './enums/hours-report-group-by.enum';
import { HoursExportQuery } from './dtos/hours-export-query.dto';
import { HoursBilling } from './enums/hours-billing.enum';
import { Team } from 'src/teams/entities/team.entity';
import { TeamVisibilityService } from 'src/teams/team-visibility.service';

/** What every report returns besides its rows and totals. */
export interface ReportCoverage {
  /** True while any month in the range can still be edited. */
  isProvisional: boolean;
  /**
   * The last day counted when the range reaches today or later; null when the
   * whole range was counted.
   */
  countedUntil: string | null;
}

export interface ReportingMonth {
  /** YYYY-MM */
  month: string;
  state: ReportingMonthState;
  /** The last editable day while the month is open or in its grace window. */
  editableUntil: string | null;
  /** Who last reopened or closed the month by hand; null while nobody has. */
  changedBy: string | null;
  /** When that happened (ISO 8601); null while nobody has. */
  changedAt: string | null;
}

type MonthChange = Pick<ReportingMonth, 'changedBy' | 'changedAt'>;

export interface HoursSplit {
  /** Time marked billable, on any project. */
  billableMinutes: number;
  /** Time not marked billable, on any project. */
  nonBillableMinutes: number;
  totalMinutes: number;
}

export interface HoursReportRow extends HoursSplit {
  /** The project, activity or person id. */
  id: string;
  name: string;
  /** The client for a project, the category for an activity, the position for a person. */
  detail: string | null;
  /** Planned for the same days; null by activity, which plans don't have. */
  plannedMinutes: number | null;
}

export interface HoursReport extends ReportCoverage {
  /** The grouping these rows were built with. */
  groupBy: HoursReportGroupBy;
  rows: HoursReportRow[];
  totals: HoursSplit & Pick<HoursReportRow, 'plannedMinutes'>;
}

interface HoursReportRawRow {
  id: string;
  name: string;
  detail: string | null;
  billableMinutes: string;
  nonBillableMinutes: string;
  totalMinutes: string;
}

/** One person's minutes on one day. */
export interface DayMinutes {
  userId: string;
  date: string;
  loggedMinutes: number;
  billableMinutes: number;
  plannedMinutes: number;
}

interface DayMinutesRawRow {
  userId: string;
  date: string;
  loggedMinutes?: string;
  billableMinutes?: string;
  plannedMinutes?: string;
}

/** One row of the hours export: a person's time on one day, project, activity and billing. */
export interface HoursExportRow {
  date: string;
  person: string;
  email: string;
  client: string | null;
  project: string;
  activity: string;
  category: string | null;
  billing: HoursBilling;
  minutes: number;
  /** False while the month can still be edited, so the figure may change. */
  isPeriodClosed: boolean;
}

interface HoursExportRawRow {
  date: string;
  person: string;
  email: string;
  client: string | null;
  project: string;
  activity: string;
  category: string | null;
  billing: HoursBilling;
  minutes: string;
}

/** An empty client name counts as no client, which means internal work. */
const CLIENT_NAME = `NULLIF(p.client_name, '')`;

/**
 * Client names are free text and older ones were stored lowercase, so "Acme"
 * and "acme" are one client. The export shows each with a spelling that has
 * capitals when there is one, the same on every row.
 */
const CLIENT_GROUP = `LOWER(${CLIENT_NAME})`;
const CLIENT_EXPORT_NAME = `COALESCE(
  MAX(CASE WHEN ${CLIENT_NAME} <> LOWER(${CLIENT_NAME}) THEN ${CLIENT_NAME} END)
    OVER (PARTITION BY ${CLIENT_GROUP}),
  MIN(${CLIENT_NAME}) OVER (PARTITION BY ${CLIENT_GROUP})
)`;

const BILLING = `CASE
  WHEN tl.is_billable THEN '${HoursBilling.BILLABLE}'
  ELSE '${HoursBilling.NON_BILLABLE}'
END`;

interface HoursGrouping {
  id: string;
  name: string;
  detail: string;
  groupBy: string[];
}

const HOURS_GROUPINGS: Record<HoursReportGroupBy, HoursGrouping> = {
  [HoursReportGroupBy.PROJECT]: {
    id: 'p.id',
    name: 'p.name',
    detail: CLIENT_NAME,
    groupBy: ['p.id'],
  },
  [HoursReportGroupBy.ACTIVITY]: {
    id: 'a.id',
    name: 'a.name',
    detail: 'c.name',
    groupBy: ['a.id', 'c.name'],
  },
  [HoursReportGroupBy.PERSON]: {
    id: 'u.id',
    name: `u.first_name || ' ' || u.last_name`,
    detail: 'u.position',
    groupBy: ['u.id'],
  },
};

/** Plans are made per person, project and day, so they can be summed these ways only. */
const PLANNED_GROUPINGS = new Set([
  HoursReportGroupBy.PROJECT,
  HoursReportGroupBy.PERSON,
]);

interface PlannedRawRow {
  id: string;
  name: string;
  detail: string | null;
  minutes: string;
}

const DEFAULT_MONTHS_LISTED = 12;
const MAX_MONTHS_LISTED = 36;

@Injectable()
export class ReportingService {
  constructor(
    @InjectRepository(ReportingPeriod)
    private readonly periodRepo: Repository<ReportingPeriod>,
    @InjectRepository(Company)
    private readonly companyRepo: Repository<Company>,
    private readonly teamVisibility: TeamVisibilityService,
    private readonly periodLocks: PeriodLocksService,
  ) {}

  // ==========================================
  // REPORTING PERIODS
  // ==========================================

  /** Months from `from` to `to` (YYYY-MM), newest first, with their state. */
  async listMonths(
    companyId: string,
    query: ReportingPeriodsQuery,
  ): Promise<ReportingMonth[]> {
    const today = await findCompanyToday(this.companyRepo.manager, companyId);
    const lastMonth = firstDayOfMonth(query.to ?? today);
    const firstMonth = query.from
      ? firstDayOfMonth(query.from)
      : addMonths(lastMonth, -(DEFAULT_MONTHS_LISTED - 1));

    if (firstMonth > lastMonth) {
      throw new BadRequestException('from cannot be after to');
    }

    const months = monthsBetween(firstMonth, lastMonth);
    if (months.length > MAX_MONTHS_LISTED) {
      throw new BadRequestException(
        `At most ${MAX_MONTHS_LISTED} months can be listed at once`,
      );
    }

    const periods = await this.periodRepo.find({
      where: { companyId, month: In(months) },
      relations: { changedBy: true },
    });
    const periodByMonth = new Map(
      periods.map((period) => [period.month, period]),
    );
    const reopened = new Set(
      periods
        .filter((period) => period.status === ReportingPeriodStatus.OPEN)
        .map((period) => period.month),
    );

    return months.reverse().map((month) => {
      const state = this.stateOf(month, today, reopened);
      const isEditable =
        state === ReportingMonthState.OPEN ||
        state === ReportingMonthState.GRACE;

      return {
        month: toMonthKey(month),
        state,
        editableUntil: isEditable ? editableUntil(month) : null,
        ...this.changeOf(periodByMonth.get(month)),
      };
    });
  }

  async reopenMonth(
    companyId: string,
    monthKey: string,
    actorId: string,
  ): Promise<ReportingMonth> {
    const month = firstDayOfMonth(monthKey);
    const today = await findCompanyToday(this.companyRepo.manager, companyId);

    if (!isAutoLocked(month, today)) {
      throw new BadRequestException(
        `${monthKey} is not locked yet: it can be edited until ${editableUntil(month)}`,
      );
    }

    return this.periodRepo.manager.transaction(async (manager) => {
      const period =
        (await this.findPeriodForUpdate(manager, companyId, month)) ??
        manager.create(ReportingPeriod, { companyId, month });

      if (period.status === ReportingPeriodStatus.OPEN) {
        throw new ConflictException(`${monthKey} is already reopened`);
      }

      period.status = ReportingPeriodStatus.OPEN;
      period.changedById = actorId;

      // A month reopened for the first time has no row to lock, so a second
      // Reopen racing this one hits the unique index instead.
      try {
        await manager.save(period);
      } catch (error) {
        if (isDatabaseConflictError(error)) {
          throw new ConflictException(`${monthKey} is already reopened`);
        }
        throw error;
      }

      return {
        month: monthKey,
        state: ReportingMonthState.REOPENED,
        editableUntil: null,
        ...(await this.changeOfSaved(manager, period.id)),
      };
    });
  }

  async closeMonth(
    companyId: string,
    monthKey: string,
    actorId: string,
  ): Promise<ReportingMonth> {
    return this.periodRepo.manager.transaction(async (manager) => {
      const period = await this.findPeriodForUpdate(
        manager,
        companyId,
        firstDayOfMonth(monthKey),
      );

      if (period?.status !== ReportingPeriodStatus.OPEN) {
        throw new ConflictException(
          `${monthKey} was not reopened, so there is nothing to close`,
        );
      }

      period.status = ReportingPeriodStatus.LOCKED;
      period.changedById = actorId;
      await manager.save(period);

      return {
        month: monthKey,
        state: ReportingMonthState.LOCKED,
        editableUntil: null,
        ...(await this.changeOfSaved(manager, period.id)),
      };
    });
  }

  private stateOf(
    month: string,
    today: string,
    reopened: Set<string>,
  ): ReportingMonthState {
    if (!isAutoLocked(month, today)) {
      return today <= lastDayOfMonth(month)
        ? ReportingMonthState.OPEN
        : ReportingMonthState.GRACE;
    }

    return reopened.has(month)
      ? ReportingMonthState.REOPENED
      : ReportingMonthState.LOCKED;
  }

  /** The month's row, locked against another Close or Reopen until the transaction ends. */
  private findPeriodForUpdate(
    manager: EntityManager,
    companyId: string,
    month: string,
  ): Promise<ReportingPeriod | null> {
    return manager.findOne(ReportingPeriod, {
      where: { companyId, month },
      lock: { mode: 'pessimistic_write' },
    });
  }

  private changeOf(period: ReportingPeriod | undefined): MonthChange {
    if (!period) return { changedBy: null, changedAt: null };

    return {
      changedBy: period.changedBy
        ? `${period.changedBy.firstName} ${period.changedBy.lastName}`
        : null,
      changedAt: period.updatedAt.toISOString(),
    };
  }

  private async changeOfSaved(
    manager: EntityManager,
    periodId: string,
  ): Promise<MonthChange> {
    const saved = await manager.findOneOrFail(ReportingPeriod, {
      where: { id: periodId },
      relations: { changedBy: true },
    });

    return this.changeOf(saved);
  }

  /**
   * Whether the range is still provisional and, when it reaches today or
   * later, the last day a report counts.
   */
  private async coverageOf(
    companyId: string,
    dateFrom: string,
    dateTo: string,
    today: string,
  ): Promise<ReportCoverage> {
    const locked = await this.findLockedMonths(
      companyId,
      dateFrom,
      dateTo,
      today,
    );
    const countedTo = lastCountedDay(dateTo, today);

    return {
      isProvisional: monthsBetween(dateFrom, dateTo).some(
        (month) => !locked.has(month),
      ),
      countedUntil: countedTo < dateTo ? countedTo : null,
    };
  }

  /** The first days of the locked months touching the range. */
  private async findLockedMonths(
    companyId: string,
    dateFrom: string,
    dateTo: string,
    today: string,
  ): Promise<Set<string>> {
    const months = monthsBetween(dateFrom, dateTo);
    const reopened = await this.periodLocks.findReopenedMonths(
      companyId,
      months,
    );

    return new Set(
      months.filter(
        (month) =>
          this.stateOf(month, today, reopened) === ReportingMonthState.LOCKED,
      ),
    );
  }

  // ==========================================
  // ANALYTICS & REPORTS
  // ==========================================

  /**
   * Logged time over a date range, finished days only, grouped one way and
   * split into billable and non-billable by each entry's flag, on any project
   * (D2). Grouped by project or person, each row also carries what was
   * planned for the same days, and a row with a plan but no time is listed too.
   */
  async getHoursReport(
    user: AuthUser,
    query: HoursReportQuery,
  ): Promise<HoursReport> {
    const { dateFrom, dateTo, groupBy } = query;

    assertDateRange(dateFrom, dateTo);

    const today = await findCompanyToday(
      this.companyRepo.manager,
      user.companyId,
    );
    const grouping = HOURS_GROUPINGS[groupBy];

    const countedTo = lastCountedDay(dateTo, today);

    const qb = this.periodRepo.manager
      .createQueryBuilder()
      .select(grouping.id, 'id')
      .addSelect(grouping.name, 'name')
      .addSelect(grouping.detail, 'detail')
      .addSelect(
        'SUM(CASE WHEN tl.is_billable THEN tl.minutes ELSE 0 END)',
        'billableMinutes',
      )
      .addSelect(
        'SUM(CASE WHEN NOT tl.is_billable THEN tl.minutes ELSE 0 END)',
        'nonBillableMinutes',
      )
      .addSelect('SUM(tl.minutes)', 'totalMinutes')
      .from('time_logs', 'tl')
      .innerJoin('project_activities', 'pa', 'pa.id = tl.project_activity_id')
      .innerJoin('projects', 'p', 'p.id = pa.project_id')
      .innerJoin('activities', 'a', 'a.id = pa.activity_id')
      .leftJoin('act_categories', 'c', 'c.id = a.category_id')
      .innerJoin('users', 'u', 'u.id = tl.user_id')
      .where('tl.company_id = :companyId', { companyId: user.companyId })
      .andWhere('tl.date BETWEEN :dateFrom AND :countedTo', {
        dateFrom,
        countedTo,
      });

    this.teamVisibility.applyUserVisibility(qb, 'tl.user_id', user, {
      includeSelf: true,
      onDays: { startColumn: 'tl.date' },
    });
    this.applyRowFilters(qb, query, user, 'tl.date');

    qb.groupBy(grouping.groupBy.join(', '));

    qb.orderBy('"totalMinutes"', 'DESC')
      .addOrderBy('"name"', 'ASC')
      .addOrderBy('"id"', 'ASC');

    const [rawRows, plannedRows] = await Promise.all([
      qb.getRawMany<HoursReportRawRow>(),
      PLANNED_GROUPINGS.has(groupBy)
        ? this.plannedRows(user, grouping, query, countedTo)
        : null,
    ]);
    const plannedById = new Map(
      plannedRows?.map((planned) => [planned.id, planned]),
    );

    const rows: HoursReportRow[] = rawRows.map((raw) => {
      const planned = plannedById.get(raw.id);

      return {
        id: raw.id,
        name: raw.name,
        detail: raw.detail,
        billableMinutes: Number(raw.billableMinutes),
        nonBillableMinutes: Number(raw.nonBillableMinutes),
        totalMinutes: Number(raw.totalMinutes),
        plannedMinutes: plannedRows ? Number(planned?.minutes ?? 0) : null,
      };
    });

    // Planned with nothing logged: after the rows with time, in the planning
    // query's order by name.
    const loggedIds = new Set(rawRows.map((raw) => raw.id));
    for (const planned of plannedRows ?? []) {
      if (loggedIds.has(planned.id)) continue;

      rows.push({
        id: planned.id,
        name: planned.name,
        detail: planned.detail,
        billableMinutes: 0,
        nonBillableMinutes: 0,
        totalMinutes: 0,
        plannedMinutes: Number(planned.minutes),
      });
    }

    const loggedTotals = rows.reduce<HoursSplit>(
      (sum, row) => ({
        billableMinutes: sum.billableMinutes + row.billableMinutes,
        nonBillableMinutes: sum.nonBillableMinutes + row.nonBillableMinutes,
        totalMinutes: sum.totalMinutes + row.totalMinutes,
      }),
      {
        billableMinutes: 0,
        nonBillableMinutes: 0,
        totalMinutes: 0,
      },
    );

    const totals = {
      ...loggedTotals,
      plannedMinutes: plannedRows
        ? rows.reduce((sum, row) => sum + (row.plannedMinutes ?? 0), 0)
        : null,
    };

    return {
      groupBy,
      rows,
      totals,
      ...(await this.coverageOf(user.companyId, dateFrom, dateTo, today)),
    };
  }

  /**
   * Planned minutes over the same days and people as the Hours report, summed
   * by its grouping, which uses only projects and people. A leaver's plans
   * after their last working day are deleted, so every plan here is on a day
   * they worked.
   */
  private plannedRows(
    user: AuthUser,
    grouping: HoursGrouping,
    query: HoursReportQuery,
    countedTo: string,
  ): Promise<PlannedRawRow[]> {
    const qb = this.periodRepo.manager
      .createQueryBuilder()
      .select(grouping.id, 'id')
      .addSelect(grouping.name, 'name')
      .addSelect(grouping.detail, 'detail')
      .addSelect('SUM(e.planned_minutes)', 'minutes')
      .from('planning_entries', 'e')
      .innerJoin('projects', 'p', 'p.id = e.project_id')
      .innerJoin('users', 'u', 'u.id = e.user_id')
      .where('e.company_id = :companyId', { companyId: user.companyId })
      .andWhere('e.date BETWEEN :dateFrom AND :countedTo', {
        dateFrom: query.dateFrom,
        countedTo,
      });

    this.teamVisibility.applyUserVisibility(qb, 'e.user_id', user, {
      includeSelf: true,
      onDays: { startColumn: 'e.date' },
    });
    this.applyRowFilters(qb, query, user, 'e.date');

    return qb
      .groupBy(grouping.groupBy.join(', '))
      .orderBy('"name"', 'ASC')
      .addOrderBy('"id"', 'ASC')
      .getRawMany<PlannedRawRow>();
  }

  /**
   * Narrows a query that joins projects as `p` and users as `u` to one
   * project or one person, the way Reports opens a project's people or a
   * person's projects, and to one team's members on the record's day.
   */
  private applyRowFilters(
    qb: SelectQueryBuilder<ObjectLiteral>,
    { projectId, userId, teamId }: HoursReportQuery,
    user: AuthUser,
    dateColumn: string,
  ): void {
    this.teamVisibility.applyTeamMembershipFilter(qb, 'u.id', teamId, user, {
      startColumn: dateColumn,
    });

    if (projectId) {
      qb.andWhere('p.id = :projectId', { projectId });
    }
    if (userId) {
      qb.andWhere('u.id = :userId', { userId });
    }
  }

  /**
   * Logged, billable and planned minutes per person and day, within what the
   * viewer sees and, under a team filter, on the team's days. The caller has
   * checked the range and cut it at `countedTo`. Days with neither time nor a
   * plan are left out.
   */
  async minutesPerPersonDay(
    user: AuthUser,
    userIds: string[],
    dateFrom: string,
    countedTo: string,
    teamId?: string,
  ): Promise<DayMinutes[]> {
    if (userIds.length === 0) return [];

    const manager = this.periodRepo.manager;
    const logged = manager
      .createQueryBuilder()
      .select('tl.user_id', 'userId')
      .addSelect(`TO_CHAR(tl.date, 'YYYY-MM-DD')`, 'date')
      .addSelect('SUM(tl.minutes)', 'loggedMinutes')
      .addSelect(
        'SUM(CASE WHEN tl.is_billable THEN tl.minutes ELSE 0 END)',
        'billableMinutes',
      )
      .from('time_logs', 'tl')
      .where('tl.company_id = :companyId', { companyId: user.companyId })
      .andWhere('tl.user_id IN (:...userIds)', { userIds })
      .andWhere('tl.date BETWEEN :dateFrom AND :countedTo', {
        dateFrom,
        countedTo,
      });
    const planned = manager
      .createQueryBuilder()
      .select('e.user_id', 'userId')
      .addSelect(`TO_CHAR(e.date, 'YYYY-MM-DD')`, 'date')
      .addSelect('SUM(e.planned_minutes)', 'plannedMinutes')
      .from('planning_entries', 'e')
      .where('e.company_id = :companyId', { companyId: user.companyId })
      .andWhere('e.user_id IN (:...userIds)', { userIds })
      .andWhere('e.date BETWEEN :dateFrom AND :countedTo', {
        dateFrom,
        countedTo,
      });

    for (const [qb, alias] of [
      [logged, 'tl'],
      [planned, 'e'],
    ] as const) {
      const onDays = { startColumn: `${alias}.date` };
      this.teamVisibility.applyUserVisibility(qb, `${alias}.user_id`, user, {
        includeSelf: true,
        onDays,
      });
      this.teamVisibility.applyTeamMembershipFilter(
        qb,
        `${alias}.user_id`,
        teamId,
        user,
        onDays,
      );
    }

    const rawRows = (
      await Promise.all([
        logged.groupBy('tl.user_id, tl.date').getRawMany<DayMinutesRawRow>(),
        planned.groupBy('e.user_id, e.date').getRawMany<DayMinutesRawRow>(),
      ])
    ).flat();

    const byPersonDay = new Map<string, DayMinutes>();
    for (const raw of rawRows) {
      const key = `${raw.userId}:${raw.date}`;
      const day = byPersonDay.get(key) ?? {
        userId: raw.userId,
        date: raw.date,
        loggedMinutes: 0,
        billableMinutes: 0,
        plannedMinutes: 0,
      };
      day.loggedMinutes += Number(raw.loggedMinutes ?? 0);
      day.billableMinutes += Number(raw.billableMinutes ?? 0);
      day.plannedMinutes += Number(raw.plannedMinutes ?? 0);
      byPersonDay.set(key, day);
    }

    return [...byPersonDay.values()];
  }

  /**
   * A team's name for the export's file, only when the caller can see the
   * team, so the name never tells a manager about a team they don't lead.
   */
  async exportTeamName(user: AuthUser, teamId: string): Promise<string | null> {
    const visibleTeamIds = await this.teamVisibility.getVisibleTeamIds(user);
    if (visibleTeamIds && !visibleTeamIds.includes(teamId)) return null;

    const team = await this.periodRepo.manager.findOne(Team, {
      where: { id: teamId, companyId: user.companyId },
      select: {
        id: true,
        name: true,
      },
    });
    return team?.name ?? null;
  }

  /**
   * The Hours report's time, for the same people and days, one row per
   * person, day, project, activity and billing, with the last day it counts,
   * which names the file. Today is read once, so the two always agree.
   */
  async getHoursExport(
    user: AuthUser,
    query: HoursExportQuery,
  ): Promise<{ rows: HoursExportRow[]; countedTo: string }> {
    const { dateFrom, dateTo } = query;

    assertDateRange(dateFrom, dateTo);

    const today = await findCompanyToday(
      this.companyRepo.manager,
      user.companyId,
    );
    const countedTo = lastCountedDay(dateTo, today);
    const qb = this.periodRepo.manager
      .createQueryBuilder()
      .select(`TO_CHAR(tl.date, 'YYYY-MM-DD')`, 'date')
      .addSelect(`u.first_name || ' ' || u.last_name`, 'person')
      .addSelect('u.email', 'email')
      .addSelect(CLIENT_EXPORT_NAME, 'client')
      .addSelect('p.name', 'project')
      .addSelect('a.name', 'activity')
      .addSelect('c.name', 'category')
      .addSelect(BILLING, 'billing')
      .addSelect('SUM(tl.minutes)', 'minutes')
      .from('time_logs', 'tl')
      .innerJoin('project_activities', 'pa', 'pa.id = tl.project_activity_id')
      .innerJoin('projects', 'p', 'p.id = pa.project_id')
      .innerJoin('activities', 'a', 'a.id = pa.activity_id')
      .leftJoin('act_categories', 'c', 'c.id = a.category_id')
      .innerJoin('users', 'u', 'u.id = tl.user_id')
      .where('tl.company_id = :companyId', { companyId: user.companyId })
      .andWhere('tl.date BETWEEN :dateFrom AND :countedTo', {
        dateFrom,
        countedTo,
      });

    this.teamVisibility.applyUserVisibility(qb, 'tl.user_id', user, {
      includeSelf: true,
      onDays: { startColumn: 'tl.date' },
    });
    this.teamVisibility.applyTeamMembershipFilter(
      qb,
      'tl.user_id',
      query.teamId,
      user,
      { startColumn: 'tl.date' },
    );

    const [rawRows, lockedMonths] = await Promise.all([
      qb
        .groupBy(
          ['tl.date', 'u.id', 'p.id', 'a.id', 'c.id', BILLING].join(', '),
        )
        .orderBy('tl.date')
        .addOrderBy('person')
        .addOrderBy('u.id')
        .addOrderBy('project')
        .addOrderBy('activity')
        .addOrderBy('billing')
        .getRawMany<HoursExportRawRow>(),
      this.findLockedMonths(user.companyId, dateFrom, dateTo, today),
    ]);

    const rows = rawRows.map((raw) => ({
      ...raw,
      minutes: Number(raw.minutes),
      isPeriodClosed: lockedMonths.has(firstDayOfMonth(raw.date)),
    }));
    return { rows, countedTo };
  }
}
