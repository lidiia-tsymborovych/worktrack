import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  EntityManager,
  In,
  IsNull,
  Repository,
  WhereExpressionBuilder,
} from 'typeorm';

import { TeamMembership } from './entities/team-membership.entity';
import { TeamRole } from './enums/team-role.enum';
import { User } from 'src/users/entities/user.entity';
import { UserRole, UserStatus } from 'src/users/enums/user-role.enum';
import { formatDay } from 'src/lib/utils/format-day.util';
import type { AuthUser } from 'src/auth/auth-strategies/types';

import {
  DateRange,
  DaySpan,
  TeamMove,
  coversADay,
  daysOutside,
  movesIn,
} from './days-in-view.util';

/** Wording for the refusal, e.g. `{ action: 'view', subject: 'time logs' }`. */
export interface UserScopeWording {
  action: string;
  subject: string;
}

/**
 * The people a manager reaches and the days they reach them on: one row per
 * membership in a team the manager leads now, covering `joined_at` up to the
 * day before `left_at`, so the day someone moves belongs to their new team.
 * Every manager check reads these rows, so another source of reach is one
 * more set of rows here.
 */
const MANAGED_REACH_SQL = `
  SELECT tm_member.user_id AS user_id,
    tm_mgr.team_id AS team_id,
    tm_member.joined_at AS reach_from,
    tm_member.left_at AS reach_to
  FROM team_memberships tm_mgr
  JOIN team_memberships tm_member ON tm_member.team_id = tm_mgr.team_id
  WHERE tm_mgr.user_id = :reachCallerId
    AND tm_mgr.role_in_team = :reachManagerRole
    AND tm_mgr.left_at IS NULL
    AND tm_mgr.company_id = :reachCompanyId
    AND tm_member.company_id = :reachCompanyId`;

export type VisibleUser = Pick<
  User,
  | 'id'
  | 'firstName'
  | 'lastName'
  | 'email'
  | 'position'
  | 'avatarUrl'
  | 'status'
  | 'lastWorkingDay'
  | 'role'
>;

export interface VisibleUsersFilter {
  teamId?: string;
  projectId?: string;
  userId?: string;
  /**
   * People with data in the view: listed even when deactivated, or no longer
   * on the filtered project.
   */
  includeUserIds?: string[];
  /** Also the deactivated people still employed on this day: the view's first. */
  stillEmployedOn?: string;
  /**
   * The view's days: a manager, and a team filter, keep the people in the
   * team on any of them. Without it, the people in it today.
   */
  during?: { from: string; to: string };
}

/** A record's days, as SQL: one date column, or a range's start and end. */
interface OnDays {
  startColumn: string;
  endColumn?: string;
}

/**
 * The days a check reaches a person on: a record's days, or `'today'` for a
 * list about now (People, pickers, project rosters), the people in a
 * manager's teams today. Named at every call site, so a list can't fall back
 * to current membership by leaving it out.
 */
type ReachDays = OnDays | 'today';

/** What a view holds of one person's range; see `daysInView`. */
export interface DaysInView {
  /** The days outside the view: another team's, or a team not led. */
  outside: DaySpan[];
  /** Where the person's days start or stop belonging to the view. */
  moves: TeamMove[];
}

interface VisibilityOptions {
  /**
   * Also let the caller through for themselves, so a manager who leads no
   * team can still read their own data and pick themselves.
   */
  includeSelf?: boolean;
  /** The record's days: a manager reaches it on any of them; or `'today'`. */
  onDays: ReachDays;
}

/**
 * The single place that answers "whose data may this person read", so time
 * logs, planning and reporting can never disagree about it.
 */
@Injectable()
export class TeamVisibilityService {
  constructor(
    @InjectRepository(TeamMembership)
    private readonly repo: Repository<TeamMembership>,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
  ) {}

  /**
   * Narrows a query to the users the caller may read: an owner sees everyone
   * in the company, a manager the members of the teams they lead now, on the
   * record's days or today (`onDays`), and anyone else only themselves.
   *
   * `userColumn` is the column holding the owning user, e.g. `t.user_id`.
   * Tenant scoping stays with the caller — this only filters by user.
   */
  applyUserVisibility(
    qb: WhereExpressionBuilder,
    userColumn: string,
    user: AuthUser,
    options: VisibilityOptions,
  ): void {
    if (user.role === UserRole.OWNER) return;

    if (user.role === UserRole.MANAGER) {
      const reached = `EXISTS (
          SELECT 1 FROM (${MANAGED_REACH_SQL}) reach
          WHERE reach.user_id = ${userColumn}
            AND ${coversDays('reach.reach_from', 'reach.reach_to', options.onDays)}
        )`;

      qb.andWhere(
        options.includeSelf
          ? `(${reached} OR ${userColumn} = :reachCallerId)`
          : reached,
        this.reachParameters(user),
      );
      return;
    }

    qb.andWhere(`${userColumn} = :reachCallerId`, {
      reachCallerId: user.id,
    });
  }

  /**
   * Of the given user ids, the ones the caller may see today: the `'today'`
   * form of `applyUserVisibility`, for callers holding a list of ids rather
   * than a query — including its convention that tenant scoping stays with
   * the caller, so an owner gets every id back untouched.
   */
  async filterVisibleUserIds(
    userIds: string[],
    user: AuthUser,
    options: Pick<VisibilityOptions, 'includeSelf'> = {},
    manager: EntityManager = this.repo.manager,
  ): Promise<Set<string>> {
    const uniqueIds = Array.from(new Set(userIds));
    if (!uniqueIds.length) return new Set();

    if (user.role === UserRole.OWNER) return new Set(uniqueIds);

    const includesSelf = uniqueIds.includes(user.id);

    if (user.role !== UserRole.MANAGER) {
      return new Set(includesSelf ? [user.id] : []);
    }

    const self = options.includeSelf && includesSelf ? [user.id] : [];

    const qb = manager
      .createQueryBuilder(TeamMembership, 'tm')
      .select('DISTINCT tm.user_id', 'userId')
      .where('tm.user_id IN (:...scopeUserIds)', { scopeUserIds: uniqueIds })
      .andWhere('tm.company_id = :scopeCompanyId', {
        scopeCompanyId: user.companyId,
      })
      .andWhere('tm.left_at IS NULL');

    this.applyUserVisibility(qb, 'tm.user_id', user, { onDays: 'today' });

    const rows = await qb.getRawMany<{ userId: string }>();

    return new Set([...self, ...rows.map((row) => row.userId)]);
  }

  /**
   * Refuses the caller when they may read none of the person's records: an
   * owner reads anyone in their company, a manager the people in the teams
   * they lead, on the days they were in them, anyone else only themselves.
   * Which records, by day, is for the query to narrow (`onDays`).
   */
  async assertCanReadUser(
    userId: string,
    user: AuthUser,
    wording: UserScopeWording,
  ): Promise<void> {
    if (await this.isSelfOrOwnerOf(userId, user)) return;

    if (
      user.role === UserRole.MANAGER &&
      (await this.reachSpans(userId, user)).some(coversADay)
    ) {
      return;
    }

    throw outOfScope(user, wording);
  }

  /**
   * Refuses the caller unless they may write the person's records on every
   * day of the range: an owner for anyone in their company, a manager on the
   * days the person was in a team they lead, anyone else only for themselves.
   */
  async assertCanWriteUser(
    userId: string,
    user: AuthUser,
    wording: UserScopeWording,
    range: DateRange,
    // A transaction's, when one is open (see `CapacityService.calendarFor`).
    manager: EntityManager = this.repo.manager,
  ): Promise<void> {
    if (await this.isSelfOrOwnerOf(userId, user, manager)) return;

    const spans =
      user.role === UserRole.MANAGER
        ? await this.reachSpans(userId, user, manager)
        : [];

    // Someone the manager reaches on other days is named with the day missed;
    // anyone else is refused without saying who they are.
    if (spans.length > 0) {
      const firstMissed = daysOutside(range, spans).at(0)?.from;
      if (!firstMissed) return;

      const person = await manager.findOne(User, {
        select: {
          id: true,
          firstName: true,
          lastName: true,
        },
        where: { id: userId, companyId: user.companyId },
      });
      if (!person) throw new NotFoundException('User not found');

      throw new ForbiddenException(
        `You can't ${wording.action} ${wording.subject} here: ${person.firstName} ${person.lastName} isn't in a team you lead on ${formatDay(firstMissed)}`,
      );
    }

    throw outOfScope(user, wording);
  }

  /**
   * True for the caller themselves and for an owner acting on someone in
   * their company; an owner naming nobody in it is refused as not found.
   */
  private async isSelfOrOwnerOf(
    userId: string,
    user: AuthUser,
    manager: EntityManager = this.repo.manager,
  ): Promise<boolean> {
    if (userId === user.id) return true;
    if (user.role !== UserRole.OWNER) return false;

    const exists = await manager.exists(User, {
      where: { id: userId, companyId: user.companyId },
    });
    if (!exists) throw new NotFoundException('User not found');
    return true;
  }

  /** The days the manager reaches the person on. */
  private reachSpans(
    userId: string,
    user: AuthUser,
    manager?: EntityManager,
  ): Promise<DaySpan[]> {
    return this.managedSpans(user, [userId], undefined, manager);
  }

  /**
   * The `MANAGED_REACH_SQL` rows of the given people, under a team filter only
   * that team's, with the days as text so they compare as the app's do.
   */
  private managedSpans(
    user: AuthUser,
    userIds: string[],
    teamId?: string,
    manager: EntityManager = this.repo.manager,
  ): Promise<(DaySpan & { userId: string })[]> {
    const qb = manager
      .createQueryBuilder()
      .select([
        'reach.user_id AS "userId"',
        `to_char(reach.reach_from, 'YYYY-MM-DD') AS "from"`,
        `to_char(reach.reach_to, 'YYYY-MM-DD') AS "until"`,
      ])
      .from(`(${MANAGED_REACH_SQL})`, 'reach')
      .where('reach.user_id IN (:...reachUserIds)', { reachUserIds: userIds })
      .setParameters(this.reachParameters(user));
    if (teamId)
      qb.andWhere('reach.team_id = :reachTeamId', { reachTeamId: teamId });

    return qb.getRawMany();
  }

  private reachParameters(user: AuthUser) {
    return {
      reachCallerId: user.id,
      reachManagerRole: TeamRole.MANAGER,
      reachCompanyId: user.companyId,
    };
  }

  /**
   * The people a week view lists: everyone the caller may see who is active,
   * plus the deactivated ones named in `includeUserIds`.
   */
  async findVisibleUsers(
    user: AuthUser,
    filter: VisibleUsersFilter = {},
    options: Pick<VisibilityOptions, 'includeSelf'> = {},
  ): Promise<VisibleUser[]> {
    const qb = this.userRepo
      .createQueryBuilder('u')
      .select([
        'u.id',
        'u.firstName',
        'u.lastName',
        'u.email',
        'u.position',
        'u.avatarUrl',
        'u.status',
        'u.lastWorkingDay',
        'u.role',
      ])
      .where('u.company_id = :companyId', { companyId: user.companyId });

    const onDays: ReachDays = filter.during
      ? {
          startColumn: 'CAST(:visibleFrom AS date)',
          endColumn: 'CAST(:visibleTo AS date)',
        }
      : 'today';
    if (filter.during) {
      qb.setParameters({
        visibleFrom: filter.during.from,
        visibleTo: filter.during.to,
      });
    }

    this.applyUserVisibility(qb, 'u.id', user, { ...options, onDays });
    this.applyTeamMembershipFilter(qb, 'u.id', filter.teamId, user, onDays);

    if (filter.userId) {
      qb.andWhere('u.id = :visibleUserId', { visibleUserId: filter.userId });
    }

    const hasIncludedUsers = Boolean(filter.includeUserIds?.length);
    if (hasIncludedUsers) {
      qb.setParameter('includeUserIds', filter.includeUserIds);
    }

    // A project's past keeps the people removed from it since: they are
    // listed while they have data in the view.
    if (filter.projectId) {
      const onProject = `EXISTS (
          SELECT 1
          FROM project_users pu
          WHERE pu.project_id = :visibleProjectId
            AND pu.user_id = u.id
        )`;
      qb.andWhere(
        hasIncludedUsers
          ? `(${onProject} OR u.id IN (:...includeUserIds))`
          : onProject,
        { visibleProjectId: filter.projectId },
      );
    }

    // Deactivated people are listed only with a reason: they are named, or
    // they were still employed on the view's first day.
    const alsoListed: string[] = [];
    if (hasIncludedUsers) {
      alsoListed.push('u.id IN (:...includeUserIds)');
    }
    if (filter.stillEmployedOn) {
      alsoListed.push('u.last_working_day >= :stillEmployedOn');
      qb.setParameter('stillEmployedOn', filter.stillEmployedOn);
    }
    qb.andWhere(
      alsoListed.length
        ? `(u.status = :activeStatus OR ${alsoListed.join(' OR ')})`
        : 'u.status = :activeStatus',
      { activeStatus: UserStatus.ACTIVE },
    );

    return qb
      .orderBy('u.firstName', 'ASC')
      .addOrderBy('u.lastName', 'ASC')
      .addOrderBy('u.id', 'ASC')
      .getMany();
  }

  /**
   * Filters the query to the members of the given team, on the record's days
   * or today (`onDays`).
   *
   * The caller's visibility scope is applied separately, so passing a team
   * the caller cannot access results in no matching users.
   */
  applyTeamMembershipFilter(
    qb: WhereExpressionBuilder,
    userColumn: string,
    teamId: string | undefined,
    user: AuthUser,
    onDays: ReachDays,
  ): void {
    if (!teamId) return;

    qb.andWhere(
      `EXISTS (
        SELECT 1
        FROM team_memberships tm_team
        WHERE tm_team.user_id = ${userColumn}
          AND tm_team.team_id = :teamFilterTeamId
          AND tm_team.company_id = :teamFilterCompanyId
          AND ${coversDays('tm_team.joined_at', 'tm_team.left_at', onDays)}
      )`,
      {
        teamFilterTeamId: teamId,
        teamFilterCompanyId: user.companyId,
      },
    );
  }

  /**
   * For each person, what a view of the range holds of them: an owner's every
   * day, a manager's the days they were in a team the manager leads, a team
   * filter that team's days, and anyone else's none. A viewer's own row is
   * every day, as their own records always are.
   */
  async daysInView(
    user: AuthUser,
    userIds: string[],
    range: DateRange,
    teamId?: string,
    manager?: EntityManager,
  ): Promise<Map<string, DaysInView>> {
    const spans = await this.viewSpans(user, userIds, teamId, manager);

    return new Map(
      userIds.map((id) => {
        // Undefined holds every day.
        const inView =
          !spans || (id === user.id && !teamId)
            ? undefined
            : (spans.get(id) ?? []);
        return [
          id,
          {
            outside: daysOutside(range, inView),
            moves: movesIn(range, inView),
          },
        ];
      }),
    );
  }

  /**
   * The memberships that give each person's days in a view, or undefined
   * when the view holds every day.
   */
  private async viewSpans(
    user: AuthUser,
    userIds: string[],
    teamId?: string,
    manager?: EntityManager,
  ): Promise<Map<string, DaySpan[]> | undefined> {
    if (userIds.length === 0) return undefined;

    let rows: (DaySpan & { userId: string })[];
    if (user.role === UserRole.MANAGER) {
      rows = await this.managedSpans(user, userIds, teamId, manager);
      // Their own days under a team filter are that team's, led or not.
      if (teamId && userIds.includes(user.id)) {
        rows.push(
          ...(await this.membershipSpans(user, teamId, [user.id], manager)),
        );
      }
    } else if (teamId) {
      rows = await this.membershipSpans(user, teamId, userIds, manager);
    } else if (user.role === UserRole.OWNER) {
      return undefined;
    } else {
      // Anyone else reads only themselves, whose days `daysInView` keeps whole.
      rows = [];
    }

    const byUser = new Map<string, DaySpan[]>();
    for (const { userId, from, until } of rows) {
      byUser.set(userId, [...(byUser.get(userId) ?? []), { from, until }]);
    }
    return byUser;
  }

  /** The given people's memberships of one team, as spans. */
  private async membershipSpans(
    user: AuthUser,
    teamId: string,
    userIds: string[],
    manager: EntityManager = this.repo.manager,
  ): Promise<(DaySpan & { userId: string })[]> {
    const memberships = await manager.find(TeamMembership, {
      select: {
        userId: true,
        joinedAt: true,
        leftAt: true,
      },
      where: { companyId: user.companyId, teamId, userId: In(userIds) },
    });
    return memberships.map(({ userId, joinedAt, leftAt }) => ({
      userId,
      from: joinedAt,
      until: leftAt,
    }));
  }

  /**
   * The teams the caller may see: every team for an owner, the teams they
   * actively lead for a manager. Returns ids so callers can keep their own
   * query shape.
   */
  async getVisibleTeamIds(
    user: AuthUser,
    manager: EntityManager = this.repo.manager,
  ): Promise<string[] | null> {
    if (user.role === UserRole.OWNER) return null;

    const memberships = await manager.find(TeamMembership, {
      select: {
        teamId: true,
      },
      where: {
        userId: user.id,
        companyId: user.companyId,
        roleInTeam: TeamRole.MANAGER,
        leftAt: IsNull(),
      },
    });

    return memberships.map((membership) => membership.teamId);
  }

  /** True when the caller currently leads a team the given user belongs to. */
  async isUserInManagedTeams(userId: string, user: AuthUser): Promise<boolean> {
    const spans = await this.reachSpans(userId, user);
    return spans.some((span) => span.until === null);
  }
}

/**
 * SQL: a membership from `fromColumn` up to the day before `untilColumn`
 * covers one of the record's days, or is open today.
 */
const coversDays = (
  fromColumn: string,
  untilColumn: string,
  onDays: ReachDays,
): string =>
  onDays === 'today'
    ? `${untilColumn} IS NULL`
    : `${fromColumn} <= ${onDays.endColumn ?? onDays.startColumn}
        AND (${untilColumn} IS NULL OR ${onDays.startColumn} < ${untilColumn})`;

/** The refusal for somebody wholly outside the caller's scope. */
const outOfScope = (user: AuthUser, wording: UserScopeWording) =>
  new ForbiddenException(
    user.role === UserRole.MANAGER
      ? `You can only ${wording.action} ${wording.subject} of users in teams you manage`
      : `You can only ${wording.action} your own ${wording.subject}`,
  );
