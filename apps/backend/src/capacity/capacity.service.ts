import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  Between,
  EntityManager,
  In,
  LessThanOrEqual,
  MoreThan,
  MoreThanOrEqual,
  Repository,
} from 'typeorm';

import { Company } from 'src/companies/entities/company.entity';
import { findCompanyToday } from 'src/companies/company-today.util';
import { User } from 'src/users/entities/user.entity';
import { UserStatus } from 'src/users/enums/user-role.enum';
import { UserInactivePeriod } from 'src/users/entities/user-inactive-period.entity';
import { PlanningEntry } from 'src/planning/entities/planning-entry.entity';
import { formatDay } from 'src/lib/utils/format-day.util';
import { lockUser } from 'src/users/lock-user.util';
import { PeriodLocksService } from 'src/reporting/period-locks.service';
import { DaySpan } from 'src/teams/days-in-view.util';

import { UserCapacity } from './entities/user-capacity.entity';
import { CompanyStandardDay } from './entities/company-standard-day.entity';
import { WORKING_DAYS_PER_WEEK, addDays, isoDateIn } from './working-days.util';

export interface CapacityTimeline {
  minutesPerWeekOn: (date: string) => number;
  /**
   * The person's working day on the date: a fifth of their week, the day both
   * expected hours and the planning limit count.
   */
  minutesPerDayOn: (date: string) => number;
}

/** What a day-by-day walk needs from the company. */
export interface CompanyCalendar {
  timezone: string;
  /** The standard day on each date, for people without hours of their own. */
  defaultTimeline: CapacityTimeline;
}

/** Deactivated from `from` up to the day before `until`; `until` is null while they still are. */
export type InactiveSpell = DaySpan;

/** The first day somebody is expected to work, and the spells they were not. */
export interface ActiveDates {
  startDate: string;
  inactiveSpells: InactiveSpell[];
}

export interface CapacityChange {
  validFrom: string;
  minutesPerWeek: number;
}

export interface StandardDayChange {
  validFrom: string;
  hoursPerDay: number;
}

/** The company's standard day today, and the change scheduled after it. */
export interface StandardDay {
  hoursPerDay: number;
  upcoming: StandardDayChange | null;
}

export interface CurrentCapacity {
  userId: string;
  minutesPerWeek: number;
  validFrom: string | null;
  isCompanyDefault: boolean;
  /** The change that starts after today; there is at most one. */
  upcoming: CapacityChange | null;
}

@Injectable()
export class CapacityService {
  constructor(
    @InjectRepository(UserCapacity)
    private readonly repo: Repository<UserCapacity>,
    @InjectRepository(Company)
    private readonly companyRepo: Repository<Company>,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    @InjectRepository(CompanyStandardDay)
    private readonly standardDayRepo: Repository<CompanyStandardDay>,
    private readonly periodLocks: PeriodLocksService,
  ) {}

  /**
   * The reads below take a transaction's `manager` when one is open: a read
   * through the repositories would wait for a second connection while the
   * transaction holds the first, and enough writes at once would leave the
   * pool with none to give. On that one connection they run one after another.
   */
  async calendarFor(
    companyId: string,
    manager: EntityManager = this.repo.manager,
  ): Promise<CompanyCalendar> {
    const company = await manager.findOne(Company, {
      where: { id: companyId },
      select: {
        id: true,
        timezone: true,
        standardWorkHoursPerDay: true,
      },
    });
    const changes = await manager.find(CompanyStandardDay, {
      where: { companyId },
      order: { validFrom: 'ASC' },
      select: {
        validFrom: true,
        hoursPerDay: true,
      },
    });

    if (!company) throw new NotFoundException('Company not found');

    return {
      timezone: company.timezone,
      defaultTimeline: standardDayTimeline(
        company.standardWorkHoursPerDay,
        changes,
      ),
    };
  }

  /**
   * Builds capacity timelines for multiple users in one query
   * to avoid querying the database separately for each user.
   */
  async timelinesFor(
    companyId: string,
    userIds: string[],
    until: string,
    defaultTimeline?: CapacityTimeline,
    manager: EntityManager = this.repo.manager,
  ): Promise<Map<string, CapacityTimeline>> {
    const fallback =
      defaultTimeline ??
      (await this.calendarFor(companyId, manager)).defaultTimeline;
    const timelines = new Map<string, CapacityTimeline>();

    if (userIds.length === 0) return timelines;

    const rows = await manager.find(UserCapacity, {
      where: {
        companyId,
        userId: In(userIds),
        validFrom: LessThanOrEqual(until),
      },
      order: { userId: 'ASC', validFrom: 'ASC' },
      select: {
        userId: true,
        validFrom: true,
        minutesPerWeek: true,
      },
    });

    const byUser = new Map<string, UserCapacity[]>();
    for (const row of rows) {
      const existing = byUser.get(row.userId);
      if (existing) existing.push(row);
      else byUser.set(row.userId, [row]);
    }

    for (const userId of userIds) {
      timelines.set(
        userId,
        buildTimeline(byUser.get(userId) ?? [], fallback.minutesPerWeekOn),
      );
    }

    return timelines;
  }

  async timelineFor(
    companyId: string,
    userId: string,
    until: string,
    manager?: EntityManager,
  ): Promise<CapacityTimeline> {
    const timelines = await this.timelinesFor(
      companyId,
      [userId],
      until,
      undefined,
      manager,
    );
    return timelines.get(userId)!;
  }

  async minutesPerWeekOn(
    companyId: string,
    userId: string,
    date: string,
  ): Promise<number> {
    const timeline = await this.timelineFor(companyId, userId, date);
    return timeline.minutesPerWeekOn(date);
  }

  /**
   * The days each person can be expected to work, where the company is: from
   * the day their account was created, so someone who joins on a Wednesday is
   * not behind for Monday and Tuesday, except after a last working day until
   * they came back.
   */
  async activeDatesFor(
    companyId: string,
    userIds: string[],
    timezone: string,
    manager: EntityManager = this.repo.manager,
  ): Promise<Map<string, ActiveDates>> {
    const activeDates = new Map<string, ActiveDates>();

    if (userIds.length === 0) return activeDates;

    const users = await manager.find(User, {
      where: { companyId, id: In(userIds) },
      select: {
        id: true,
        createdAt: true,
        status: true,
        lastWorkingDay: true,
      },
    });
    const inactivePeriods = await manager.find(UserInactivePeriod, {
      where: { companyId, userId: In(userIds) },
      select: {
        userId: true,
        lastWorkingDay: true,
        firstDayBack: true,
      },
    });

    for (const user of users) {
      const inactiveSpells: InactiveSpell[] = inactivePeriods
        .filter((period) => period.userId === user.id)
        .map((period) => ({
          from: addDays(period.lastWorkingDay, 1),
          until: period.firstDayBack,
        }));
      if (user.status === UserStatus.DEACTIVATED && user.lastWorkingDay) {
        inactiveSpells.push({
          from: addDays(user.lastWorkingDay, 1),
          until: null,
        });
      }

      activeDates.set(user.id, {
        startDate: isoDateIn(user.createdAt, timezone),
        inactiveSpells,
      });
    }

    return activeDates;
  }

  /**
   * Refuses time or an absence dated when the person was not employed: after
   * their last working day, or inside a spell they were away for and came
   * back from. Nothing is expected of those days, so a record
   * there is always a mistake. Days before they left stay open to correction.
   */
  async assertEmployedOn(
    manager: EntityManager,
    companyId: string,
    userId: string,
    from: string,
    to = from,
  ): Promise<void> {
    const { timezone } = await this.calendarFor(companyId, manager);
    const activeDates = await this.activeDatesFor(
      companyId,
      [userId],
      timezone,
      manager,
    );
    const overlapping = activeDates
      .get(userId)
      ?.inactiveSpells.find(
        (spell) =>
          spell.from <= to && (spell.until === null || spell.until > from),
      );

    if (!overlapping) return;

    throw new BadRequestException(
      overlapping.until === null
        ? `This person's last working day was ${addDays(overlapping.from, -1)}; nothing can be recorded after it`
        : `This person was deactivated from ${overlapping.from} and back on ${overlapping.until}; nothing can be recorded in between`,
    );
  }

  /** Today where the company is, so every view agrees on which day it is. */
  today(companyId: string): Promise<string> {
    return findCompanyToday(this.companyRepo.manager, companyId);
  }

  /** What the panel shows: the row in force today, or the company default, and what comes after it. */
  async currentFor(
    companyId: string,
    userId: string,
    onDate?: string,
  ): Promise<CurrentCapacity> {
    await this.findUserInCompany(companyId, userId);

    const today = await this.today(companyId);
    const date = onDate ?? today;

    const [row, next] = await Promise.all([
      this.repo.findOne({
        where: { companyId, userId, validFrom: LessThanOrEqual(date) },
        order: { validFrom: 'DESC' },
      }),
      this.repo.findOne({
        where: { companyId, userId, validFrom: MoreThan(today) },
        order: { validFrom: 'ASC' },
        select: {
          validFrom: true,
          minutesPerWeek: true,
        },
      }),
    ]);
    const upcoming = next
      ? { validFrom: next.validFrom, minutesPerWeek: next.minutesPerWeek }
      : null;

    if (row) {
      return {
        userId,
        minutesPerWeek: row.minutesPerWeek,
        validFrom: row.validFrom,
        isCompanyDefault: false,
        upcoming,
      };
    }

    const { defaultTimeline } = await this.calendarFor(companyId);

    return {
      userId,
      minutesPerWeek: defaultTimeline.minutesPerWeekOn(date),
      validFrom: null,
      isCompanyDefault: true,
      upcoming,
    };
  }

  /**
   * Sets somebody's capacity from a date. Setting the same date twice replaces
   * that row rather than failing, so a typo can be corrected the same day.
   * A date after today replaces the change already scheduled, if any. 0h
   * deletes the person's plans from that date.
   */
  async setCapacity(
    companyId: string,
    userId: string,
    minutesPerWeek: number,
    validFrom: string,
    actorId: string,
  ): Promise<CurrentCapacity> {
    const user = await this.findUserInCompany(companyId, userId);

    // Their working hours are edited once they're reactivated.
    if (user.status === UserStatus.DEACTIVATED) {
      throw new BadRequestException(
        'Reactivate this person before changing their working hours.',
      );
    }

    const today = await this.today(companyId);

    // The lock check runs inside the write's transaction, so a Close at the
    // same moment waits for it (see PeriodLocksService).
    await this.repo.manager.transaction(async (manager) => {
      // A change effective on or before the last closed day would silently
      // rewrite what was expected of somebody in a month already signed off.
      await this.periodLocks.assertAfterLockedMonths(
        manager,
        companyId,
        validFrom,
        `Working hours can't change from ${formatDay(validFrom)}`,
      );

      // One change waits ahead at a time: scheduling another replaces it.
      // Saves for the same person queue on their row, so two can't both stay.
      await lockUser(manager, userId, companyId);
      if (validFrom > today) {
        await manager.delete(UserCapacity, {
          companyId,
          userId,
          validFrom: MoreThan(today),
        });
      }

      const rows = await manager.find(UserCapacity, {
        where: { companyId, userId },
        order: { validFrom: 'ASC' },
      });
      const existing = rows.find((row) => row.validFrom === validFrom);
      const next = rows.find((row) => row.validFrom > validFrom);
      const ownBefore = rows.findLast((row) => row.validFrom < validFrom);

      // The same hours as their own before are no change: nothing is saved,
      // and a change already on that day is removed. Someone on the company's
      // standard day always gets their own row, since the standard day can
      // change from a date of its own.
      if (ownBefore?.minutesPerWeek === minutesPerWeek) {
        if (existing) await manager.remove(existing);
      } else if (existing) {
        existing.minutesPerWeek = minutesPerWeek;
        existing.createdById = actorId;
        await manager.save(existing);
      } else {
        await manager.save(
          manager.create(UserCapacity, {
            companyId,
            userId,
            validFrom,
            minutesPerWeek,
            createdById: actorId,
          }),
        );
      }

      // A later change to these same hours no longer changes anything.
      if (next?.minutesPerWeek === minutesPerWeek) await manager.remove(next);

      // Nobody is planned at 0h, so their plans go from that day until they
      // have hours again.
      if (minutesPerWeek === 0) {
        const backToHours = rows.find(
          (row) => row.validFrom > validFrom && row.minutesPerWeek > 0,
        );
        await manager.delete(PlanningEntry, {
          companyId,
          userId,
          date: backToHours
            ? Between(validFrom, addDays(backToHours.validFrom, -1))
            : MoreThanOrEqual(validFrom),
        });
      }
    });

    return this.currentFor(companyId, userId, validFrom);
  }

  /**
   * Cancels a change that hasn't started yet; the hours before it carry on.
   * One already in force is corrected by saving hours on its date instead.
   */
  async cancelUpcoming(
    companyId: string,
    userId: string,
    validFrom: string,
  ): Promise<CurrentCapacity> {
    const user = await this.findUserInCompany(companyId, userId);

    if (user.status === UserStatus.DEACTIVATED) {
      throw new BadRequestException(
        'Reactivate this person before changing their working hours.',
      );
    }

    if (validFrom <= (await this.today(companyId))) {
      throw new BadRequestException(
        'Only a change that starts after today can be cancelled; set the hours again to correct one in force.',
      );
    }

    const { affected } = await this.repo.delete({
      companyId,
      userId,
      validFrom,
    });
    if (!affected) {
      throw new NotFoundException('No working-hours change starts that day');
    }

    return this.currentFor(companyId, userId);
  }

  async standardDayFor(companyId: string): Promise<StandardDay> {
    const today = await this.today(companyId);
    const [company, current, upcoming] = await Promise.all([
      this.companyRepo.findOne({
        where: { id: companyId },
        select: {
          id: true,
          standardWorkHoursPerDay: true,
        },
      }),
      this.standardDayRepo.findOne({
        where: { companyId, validFrom: LessThanOrEqual(today) },
        order: { validFrom: 'DESC' },
      }),
      this.standardDayRepo.findOne({
        where: { companyId, validFrom: MoreThan(today) },
        order: { validFrom: 'ASC' },
      }),
    ]);

    if (!company) throw new NotFoundException('Company not found');

    return {
      hoursPerDay: current?.hoursPerDay ?? company.standardWorkHoursPerDay,
      upcoming: upcoming
        ? { validFrom: upcoming.validFrom, hoursPerDay: upcoming.hoursPerDay }
        : null,
    };
  }

  /**
   * Sets the company's standard day from a date, the way a person's hours are
   * set: earlier days keep theirs, a locked month can't change, and a date
   * after today replaces the change already scheduled. Settings and the
   * company setup both set it this way.
   */
  async setStandardDay(
    companyId: string,
    hoursPerDay: number,
    validFrom: string,
    actorId: string,
  ): Promise<StandardDay> {
    const today = await this.today(companyId);

    await this.repo.manager.transaction(async (manager) => {
      // Saves queue on the company's row, so two can't both stay scheduled.
      const company = await manager.findOne(Company, {
        where: { id: companyId },
        select: {
          id: true,
          standardWorkHoursPerDay: true,
        },
        // Not FOR UPDATE, which would also hold up every time log or plan
        // that points at the company until this save ends.
        lock: { mode: 'for_no_key_update' },
      });
      if (!company) throw new NotFoundException('Company not found');

      await this.periodLocks.assertAfterLockedMonths(
        manager,
        companyId,
        validFrom,
        `The standard day can't change from ${formatDay(validFrom)}`,
      );

      if (validFrom > today) {
        await manager.delete(CompanyStandardDay, {
          companyId,
          validFrom: MoreThan(today),
        });
      }

      const changes = await manager.find(CompanyStandardDay, {
        where: { companyId },
        order: { validFrom: 'ASC' },
      });
      const next = changes.find((change) => change.validFrom > validFrom);
      const existing = changes.find((change) => change.validFrom === validFrom);
      const minutesPerWeek = minutesPerWeekOfDay(hoursPerDay);
      const before = standardDayTimeline(
        company.standardWorkHoursPerDay,
        changes,
      ).minutesPerWeekOn(addDays(validFrom, -1));

      // The same day as the one before is no change: nothing is saved, and
      // a change already on that day is removed.
      if (before === minutesPerWeek) {
        if (existing) await manager.remove(existing);
      } else if (existing) {
        existing.hoursPerDay = hoursPerDay;
        existing.createdById = actorId;
        await manager.save(existing);
      } else {
        await manager.save(
          manager.create(CompanyStandardDay, {
            companyId,
            validFrom,
            hoursPerDay,
            createdById: actorId,
          }),
        );
      }

      // A later change to this same day no longer changes anything.
      if (next && minutesPerWeekOfDay(next.hoursPerDay) === minutesPerWeek) {
        await manager.remove(next);
      }
    });

    return this.standardDayFor(companyId);
  }

  /** Cancels the standard day's scheduled change; the day before it carries on. */
  async cancelStandardDayChange(
    companyId: string,
    validFrom: string,
  ): Promise<StandardDay> {
    if (validFrom <= (await this.today(companyId))) {
      throw new BadRequestException(
        'Only a change that starts after today can be cancelled; set the standard day again to correct one in force.',
      );
    }

    const { affected } = await this.standardDayRepo.delete({
      companyId,
      validFrom,
    });
    if (!affected) {
      throw new NotFoundException('No standard-day change starts that day');
    }

    return this.standardDayFor(companyId);
  }

  private async findUserInCompany(
    companyId: string,
    userId: string,
  ): Promise<Pick<User, 'id' | 'status'>> {
    const user = await this.userRepo.findOne({
      where: { id: userId, companyId },
      select: {
        id: true,
        status: true,
      },
    });

    if (!user) throw new NotFoundException('User not found');

    return user;
  }
}

/**
 * The latest capacity change effective on the given date is used.
 * If there is no change yet, the fallback for that date is used.
 */
function buildTimeline(
  rows: Pick<UserCapacity, 'validFrom' | 'minutesPerWeek'>[],
  fallback: (date: string) => number,
): CapacityTimeline {
  const minutesPerWeekOn = (date: string): number => {
    let minutes = fallback(date);

    for (const row of rows) {
      if (row.validFrom > date) break;
      minutes = row.minutesPerWeek;
    }

    return minutes;
  };

  return {
    minutesPerWeekOn,
    minutesPerDayOn: (date) => minutesPerWeekOn(date) / WORKING_DAYS_PER_WEEK,
  };
}

const minutesPerWeekOfDay = (hoursPerDay: number) =>
  Math.round(hoursPerDay * 60) * WORKING_DAYS_PER_WEEK;

/** The company's standard day as a week's minutes on each date. */
function standardDayTimeline(
  hoursFromStart: number,
  changes: Pick<CompanyStandardDay, 'validFrom' | 'hoursPerDay'>[],
): CapacityTimeline {
  return buildTimeline(
    changes.map(({ validFrom, hoursPerDay }) => ({
      validFrom,
      minutesPerWeek: minutesPerWeekOfDay(hoursPerDay),
    })),
    () => minutesPerWeekOfDay(hoursFromStart),
  );
}
