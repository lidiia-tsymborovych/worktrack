import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  DataSource,
  EntityManager,
  Not,
  Repository,
  SelectQueryBuilder,
} from 'typeorm';
import { sameName } from 'src/lib/utils/same-name.util';
import { Project } from './entities/project.entity';
import { ProjectActivity } from './entities/project-activity.entity';
import { ActivitiesService } from 'src/activities/activities.service';
import { UsersService } from 'src/users/users.service';
import {
  ProjectPayload,
  UpdateProjectPayload,
} from './dtos/project-payload.dto';
import { ProjectsQuery } from './dtos/projects-query.dto';
import { AssignableActivitiesQuery } from './dtos/assignable-activities-query.dto';
import { PaginationQuery } from 'src/lib/dtos/pagination-query.dto';
import { TeamVisibilityService } from 'src/teams/team-visibility.service';
import { PlanningService } from 'src/planning/planning.service';
import { User } from 'src/users/entities/user.entity';
import { UserRole } from 'src/users/enums/user-role.enum';
import { TimeLog } from 'src/time-logs/entities/time-log.entity';
import { PlanningEntry } from 'src/planning/entities/planning-entry.entity';
import type { AuthUser } from 'src/auth/auth-strategies/types';
import { ProjectStatus } from './enums/project-status.enum';
import { ActivityStatus } from 'src/activities/enums/activity-status.enum';
import { isDatabaseConflictError } from 'src/lib/utils/is-db-conflict-error';
import { andWhereAnyContains } from 'src/lib/utils/contains-text.util';
import { orderByName } from 'src/lib/utils/order-by-name.util';
import { countPerParent } from 'src/lib/utils/count-per-parent.util';
import { pageOffset } from 'src/lib/dtos/pagination-query.dto';

/**
 * What a project offers people to log against. A removed link is kept for the
 * time already logged on it, and an archived activity keeps its links so that
 * restoring it brings it back; neither is listed as the project's.
 */
const isOffered = (projectActivity: ProjectActivity): boolean =>
  projectActivity.isActive &&
  projectActivity.activity?.status === ActivityStatus.ACTIVE;

const assertChangeable = (project: Project): void => {
  if (project.status === ProjectStatus.ARCHIVED) {
    throw new BadRequestException('An archived project cannot be changed');
  }
};

const withOfferedActivities = (project: Project): Project => {
  project.projectActivities = (project.projectActivities ?? []).filter(
    isOffered,
  );

  return project;
};

@Injectable()
export class ProjectsService {
  constructor(
    @InjectRepository(Project)
    private readonly repo: Repository<Project>,
    @InjectRepository(ProjectActivity)
    private readonly projectActivityRepo: Repository<ProjectActivity>,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    private readonly activitiesService: ActivitiesService,
    private readonly usersService: UsersService,
    private readonly teamVisibility: TeamVisibilityService,
    private readonly planning: PlanningService,
    private readonly dataSource: DataSource,
  ) {}

  private async assertUniqueName(
    companyId: string,
    name: string,
    excludeId?: string,
    manager?: EntityManager,
  ): Promise<void> {
    const repo = manager ? manager.getRepository(Project) : this.repo;
    const exists = await repo.exists({
      where: {
        companyId,
        name: sameName(name),
        ...(excludeId && { id: Not(excludeId) }),
      },
    });

    if (exists) {
      throw new ConflictException(
        `Project with name "${name}" already exists in this company`,
      );
    }
  }

  private async syncProjectActivities(
    project: Project,
    rawActivityIds: string[],
    manager: EntityManager,
  ): Promise<void> {
    const targetActivityIds = Array.from(new Set(rawActivityIds));
    const projectActivityRepo = manager.getRepository(ProjectActivity);

    const targetIdsSet = new Set(targetActivityIds);

    const availableActivities = targetActivityIds.length
      ? await this.activitiesService.findLinkableMany(
          targetActivityIds,
          project.companyId,
          manager,
        )
      : [];

    const activitiesMap = new Map(
      availableActivities.map((act) => [act.id, act]),
    );

    const existingProjectActivities = await projectActivityRepo.find({
      where: { project: { id: project.id } },
      relations: {
        activity: true,
      },
    });
    const existingMap = new Map(
      existingProjectActivities.map((pa) => [pa.activity.id, pa]),
    );

    const entitiesToSave: ProjectActivity[] = [];

    for (const activityId of targetActivityIds) {
      const existing = existingMap.get(activityId);

      if (existing) {
        if (!existing.isActive && activitiesMap.has(activityId)) {
          existing.isActive = true;
          entitiesToSave.push(existing);
        }
      } else {
        const activity = activitiesMap.get(activityId);
        if (activity) {
          entitiesToSave.push(
            projectActivityRepo.create({
              companyId: project.companyId,
              project,
              activity,
              isActive: true,
            }),
          );
        }
      }
    }

    for (const pa of existingProjectActivities) {
      if (
        !targetIdsSet.has(pa.activity.id) &&
        pa.isActive &&
        pa.activity.status === ActivityStatus.ACTIVE
      ) {
        pa.isActive = false;
        entitiesToSave.push(pa);
      }
    }

    if (entitiesToSave.length > 0) {
      await projectActivityRepo.save(entitiesToSave);
    }
  }

  /**
   * Applies the submitted membership to the project.
   *
   * Two rules meet here. The caller only ever sees the people they may assign,
   * so their list is not the whole truth: both sides of the diff are bounded
   * by that scope, and members outside it are left alone rather than read as
   * removals. And active status gates joining, not staying — only someone
   * being added is checked for it, so archiving a person neither errors nor
   * drops them.
   */
  private async syncProjectUsers(
    project: Project,
    rawUserIds: string[],
    manager: EntityManager,
    user: AuthUser,
  ): Promise<void> {
    const targetIds = new Set(rawUserIds);

    const currentRows: Array<{ user_id: string }> = await manager
      .createQueryBuilder()
      .select('pu.user_id', 'user_id')
      .from('project_users', 'pu')
      .where('pu.project_id = :projectId', { projectId: project.id })
      .getRawMany();

    const currentIds = new Set(currentRows.map((row) => row.user_id));

    const idsToAdd = [...targetIds].filter((id) => !currentIds.has(id));

    const removalCandidates = [...currentIds].filter(
      (id) => !targetIds.has(id),
    );

    // Scope first, as in `addMember`, so the answer says nothing about people outside it.
    const assignable = await this.teamVisibility.filterVisibleUserIds(
      [...idsToAdd, ...removalCandidates],
      user,
      { includeSelf: true },
      manager,
    );

    if (idsToAdd.some((id) => !assignable.has(id))) {
      throw new ForbiddenException(
        'You can only assign yourself and users in teams you manage',
      );
    }

    // Only the newcomers are checked: an existing member stays whatever their
    // status, and this also rejects an id from another company.
    if (idsToAdd.length > 0) {
      await this.usersService.findUsersByIds(
        idsToAdd,
        project.companyId,
        manager,
      );
    }

    const idsToRemove = removalCandidates.filter((id) => assignable.has(id));

    const relation = manager
      .createQueryBuilder()
      .relation(Project, 'users')
      .of(project.id);

    if (idsToAdd.length > 0) {
      await relation.add(idsToAdd);
    }

    if (idsToRemove.length > 0) {
      await this.planning.deletePlansFromToday(
        manager,
        project.companyId,
        project.id,
        idsToRemove,
      );
      await relation.remove(idsToRemove);
    }
  }

  /** The project without its members, for reading and for mutation. */
  private async findOrFail(
    id: string,
    companyId: string,
    manager?: EntityManager,
  ): Promise<Project> {
    const repo = manager ? manager.getRepository(Project) : this.repo;
    const project = await repo.findOne({
      where: { id, companyId },
      relations: {
        projectActivities: {
          activity: {
            category: true,
          },
        },
      },
    });

    if (!project) {
      throw new NotFoundException('Project not found');
    }

    return project;
  }

  /** The project's members the caller may read — their own people, plus themselves. */
  private scopedMembersQuery(
    projectId: string,
    user: AuthUser,
    manager?: EntityManager,
  ): SelectQueryBuilder<User> {
    const repo = manager ? manager.getRepository(User) : this.userRepo;

    const qb = repo
      .createQueryBuilder('u')
      .innerJoin('project_users', 'pu', 'pu.user_id = u.id')
      .where('pu.project_id = :projectId', { projectId })
      .andWhere('u.companyId = :companyId', { companyId: user.companyId })
      .orderBy('u.firstName', 'ASC')
      .addOrderBy('u.lastName', 'ASC')
      .addOrderBy('u.id', 'ASC');

    // A project's roster is about now.
    this.teamVisibility.applyUserVisibility(qb, 'u.id', user, {
      includeSelf: true,
      onDays: 'today',
    });

    return qb;
  }

  /** The same rows `scopedMembersQuery` counts, before the caller's scope. */
  private countMembers(
    projectId: string,
    user: AuthUser,
    manager?: EntityManager,
  ): Promise<number> {
    const repo = manager ? manager.getRepository(User) : this.userRepo;

    return repo
      .createQueryBuilder('u')
      .innerJoin('project_users', 'pu', 'pu.user_id = u.id')
      .where('pu.project_id = :projectId', { projectId })
      .andWhere('u.companyId = :companyId', { companyId: user.companyId })
      .getCount();
  }

  /**
   * Attaches the members this caller may read, plus the project's **true**
   * size, which a manager's shorter list would otherwise misreport.
   *
   * Only ever called on the way out. Saving a project whose `users` array is a
   * scoped subset would have TypeORM remove the members it does not hold.
   */
  private async withScopedMembers(
    project: Project,
    user: AuthUser,
    manager?: EntityManager,
  ): Promise<Project> {
    project.users = await this.scopedMembersQuery(
      project.id,
      user,
      manager,
    ).getMany();
    project.membersCount = await this.countMembers(project.id, user, manager);

    // Shaped only for the response: the loaded entity keeps every link, since
    // saving it with fewer would detach the rest.
    return withOfferedActivities(project);
  }

  /** Locked in its own query (Postgres refuses FOR UPDATE with outer joins), so link changes run one at a time. */
  private async findLockedOrFail(
    id: string,
    companyId: string,
    manager: EntityManager,
  ): Promise<Project> {
    await manager.findOne(Project, {
      where: { id, companyId },
      lock: { mode: 'pessimistic_write' },
    });

    return this.findOrFail(id, companyId, manager);
  }

  /**
   * Share-locks the people a change may add, before the project is locked: a
   * plan write locks the person, then the project, so the new `project_users`
   * row waiting on the person while the project is held could deadlock with it.
   */
  private async lockJoiningPeople(
    manager: EntityManager,
    userIds: string[],
    companyId: string,
  ): Promise<void> {
    if (!userIds.length) return;

    await manager
      .createQueryBuilder(User, 'u')
      .select('u.id')
      .setLock('pessimistic_read')
      .where('u.id IN (:...userIds)', { userIds })
      .andWhere('u.company_id = :companyId', { companyId })
      .getMany();
  }

  private changeLinks(
    id: string,
    user: AuthUser,
    change: (project: Project, manager: EntityManager) => Promise<void>,
    joiningUserIds: string[] = [],
  ): Promise<Project> {
    return this.dataSource.transaction(async (manager) => {
      await this.lockJoiningPeople(manager, joiningUserIds, user.companyId);
      const project = await this.findLockedOrFail(id, user.companyId, manager);
      assertChangeable(project);

      await change(project, manager);

      return this.withScopedMembers(
        await this.findOrFail(id, user.companyId, manager),
        user,
        manager,
      );
    });
  }

  private isMember(
    projectId: string,
    userId: string,
    manager: EntityManager,
  ): Promise<boolean> {
    return manager
      .createQueryBuilder()
      .from('project_users', 'pu')
      .where('pu.project_id = :projectId', { projectId })
      .andWhere('pu.user_id = :userId', { userId })
      .getExists();
  }

  private async assertCanAssign(
    userId: string,
    user: AuthUser,
    message: string,
    manager: EntityManager,
  ): Promise<void> {
    const assignable = await this.teamVisibility.filterVisibleUserIds(
      [userId],
      user,
      { includeSelf: true },
      manager,
    );

    if (!assignable.has(userId)) throw new ForbiddenException(message);
  }

  async list(query: ProjectsQuery, user: AuthUser) {
    // Members are counted, not loaded — the roster itself is only returned by
    // `getById` and `listUsers`.
    const qb = this.repo
      .createQueryBuilder('project')
      .leftJoinAndSelect('project.projectActivities', 'projectActivities')
      .leftJoinAndSelect('projectActivities.activity', 'activity')
      .where('project.companyId = :companyId', { companyId: user.companyId });

    if (query.status) {
      qb.andWhere('project.status = :status', { status: query.status });
    }

    if (query.search) {
      andWhereAnyContains(
        qb,
        ['project.name', 'project.clientName'],
        query.search,
      );
    }

    const [results, count] = await orderByName(
      qb,
      ['project.name'],
      'project.id',
    )
      .skip(pageOffset(query))
      .take(query.pageSize)
      .getManyAndCount();

    const membersCount = await countPerParent(
      this.userRepo
        .createQueryBuilder('u')
        .innerJoin('project_users', 'pu', 'pu.user_id = u.id'),
      'pu.project_id',
      results.map((project) => project.id),
    );
    results.forEach((project) => {
      project.membersCount = membersCount.get(project.id) ?? 0;
    });

    return { results: results.map(withOfferedActivities), count };
  }

  async getById(id: string, user: AuthUser): Promise<Project> {
    const project = await this.findOrFail(id, user.companyId);
    // Still linked, so restoring the activity brings it back here; listed
    // apart, so nothing offers it meanwhile.
    const archivedActivities = project.projectActivities
      .filter(
        (link) =>
          link.isActive && link.activity?.status === ActivityStatus.ARCHIVED,
      )
      .map((link) => link.activity);

    return {
      ...(await this.withScopedMembers(project, user)),
      archivedActivities,
    };
  }

  async create(payload: ProjectPayload, user: AuthUser): Promise<Project> {
    return this.dataSource.transaction(async (manager) => {
      const projectRepo = manager.getRepository(Project);

      await this.assertUniqueName(
        user.companyId,
        payload.name,
        undefined,
        manager,
      );

      const project = projectRepo.create({
        companyId: user.companyId,
        name: payload.name,
        clientName: payload.clientName ?? null,
        description: payload.description,
        status: ProjectStatus.ACTIVE,
      });

      let savedProject: Project;
      try {
        savedProject = await projectRepo.save(project);
      } catch (error: unknown) {
        if (isDatabaseConflictError(error)) {
          throw new ConflictException(
            `Project with name "${payload.name}" already exists in this company`,
          );
        }
        throw error;
      }

      if (payload.activityIds?.length) {
        await this.syncProjectActivities(
          savedProject,
          payload.activityIds,
          manager,
        );
      }

      if (payload.userIds?.length) {
        await this.syncProjectUsers(
          savedProject,
          payload.userIds,
          manager,
          user,
        );
      }

      // Re-read, or the response loses the activities just linked to it.
      return this.withScopedMembers(
        await this.findOrFail(savedProject.id, user.companyId, manager),
        user,
        manager,
      );
    });
  }

  async update(
    id: string,
    payload: UpdateProjectPayload,
    user: AuthUser,
  ): Promise<Project> {
    return this.dataSource.transaction(async (manager) => {
      const projectRepo = manager.getRepository(Project);
      await this.lockJoiningPeople(
        manager,
        payload.userIds ?? [],
        user.companyId,
      );
      const project = await this.findLockedOrFail(id, user.companyId, manager);
      assertChangeable(project);

      if (payload.name !== undefined) {
        await this.assertUniqueName(user.companyId, payload.name, id, manager);
        project.name = payload.name;
      }

      if (payload.clientName !== undefined) {
        project.clientName = payload.clientName;
      }

      if (payload.description !== undefined) {
        project.description = payload.description;
      }

      try {
        await projectRepo.save(project);
      } catch (error: unknown) {
        if (isDatabaseConflictError(error)) {
          throw new ConflictException(
            `Project with name "${payload.name}" already exists in this company`,
          );
        }
        throw error;
      }

      if (payload.activityIds !== undefined) {
        await this.syncProjectActivities(project, payload.activityIds, manager);
      }

      if (payload.userIds !== undefined) {
        await this.syncProjectUsers(project, payload.userIds, manager, user);
      }

      return this.withScopedMembers(
        await this.findOrFail(project.id, user.companyId, manager),
        user,
        manager,
      );
    });
  }

  /** What archiving removes: everyone's plans on it from today on. */
  async getArchiveImpact(id: string, companyId: string) {
    const project = await this.findOrFail(id, companyId);
    if (project.status === ProjectStatus.ARCHIVED) {
      throw new BadRequestException('Project is already archived');
    }

    return this.planning.plansFromToday(companyId, id);
  }

  /**
   * Nobody can log or plan on an archived project, so its plans from today on
   * go with it; its people, activities and past plans stay for restoring.
   */
  async archive(id: string, user: AuthUser): Promise<Project> {
    return this.dataSource.transaction(async (manager) => {
      const project = await this.findLockedOrFail(id, user.companyId, manager);
      if (project.status === ProjectStatus.ARCHIVED) {
        throw new BadRequestException('Project is already archived');
      }

      await manager
        .getRepository(Project)
        .update(project.id, { status: ProjectStatus.ARCHIVED });
      await this.planning.deletePlansFromToday(manager, user.companyId, id);

      return this.withScopedMembers(
        await this.findOrFail(id, user.companyId, manager),
        user,
        manager,
      );
    });
  }

  async unarchive(id: string, user: AuthUser): Promise<Project> {
    return this.dataSource.transaction(async (manager) => {
      const project = await this.findLockedOrFail(id, user.companyId, manager);
      if (project.status === ProjectStatus.ACTIVE) {
        throw new BadRequestException('Project is already active');
      }

      await manager
        .getRepository(Project)
        .update(project.id, { status: ProjectStatus.ACTIVE });

      return this.withScopedMembers(
        await this.findOrFail(id, user.companyId, manager),
        user,
        manager,
      );
    });
  }

  /** Adds one person, under the same rules as `syncProjectUsers`. */
  async addMember(
    id: string,
    userId: string,
    user: AuthUser,
  ): Promise<Project> {
    const addPerson = async (project: Project, manager: EntityManager) => {
      // Scope first, so the answer says nothing about people outside it.
      await this.assertCanAssign(
        userId,
        user,
        'You can only assign yourself and users in teams you manage',
        manager,
      );
      if (await this.isMember(project.id, userId, manager)) return;

      // Only someone joining must be active; this also rejects another company's id.
      await this.usersService.findUsersByIds(
        [userId],
        project.companyId,
        manager,
      );

      await manager
        .createQueryBuilder()
        .relation(Project, 'users')
        .of(project.id)
        .add(userId);
    };

    return this.changeLinks(id, user, addPerson, [userId]);
  }

  /** Removes one person and their future plans on the project. */
  async removeMember(
    id: string,
    userId: string,
    user: AuthUser,
  ): Promise<Project> {
    return this.changeLinks(id, user, async (project, manager) => {
      await this.assertCanAssign(
        userId,
        user,
        'You can only remove yourself and users in teams you manage',
        manager,
      );
      if (!(await this.isMember(project.id, userId, manager))) return;

      await this.planning.deletePlansFromToday(
        manager,
        project.companyId,
        project.id,
        [userId],
      );
      await manager
        .createQueryBuilder()
        .relation(Project, 'users')
        .of(project.id)
        .remove(userId);
    });
  }

  async addActivity(
    id: string,
    activityId: string,
    user: AuthUser,
  ): Promise<Project> {
    return this.changeLinks(id, user, async (project, manager) => {
      const [activity] = await this.activitiesService.findLinkableMany(
        [activityId],
        project.companyId,
        manager,
      );
      const link = project.projectActivities.find(
        (projectActivity) => projectActivity.activityId === activityId,
      );

      if (link?.isActive) return;

      const projectActivityRepo = manager.getRepository(ProjectActivity);

      if (link) {
        link.isActive = true;
        await projectActivityRepo.save(link);
        return;
      }

      await projectActivityRepo.save(
        projectActivityRepo.create({
          companyId: project.companyId,
          project,
          activity,
          isActive: true,
        }),
      );
    });
  }

  /** The time already logged on it stays. */
  async removeActivity(
    id: string,
    activityId: string,
    user: AuthUser,
  ): Promise<Project> {
    return this.changeLinks(id, user, async (project, manager) => {
      const link = project.projectActivities.find(
        (projectActivity) => projectActivity.activityId === activityId,
      );

      if (!link || !isOffered(link)) return;

      link.isActive = false;
      await manager.getRepository(ProjectActivity).save(link);
    });
  }

  /** The active projects the caller is a member of, loggable or not. */
  async listOwnProjects(user: AuthUser) {
    const [results, count] = await this.repo
      .createQueryBuilder('project')
      .innerJoin(
        'project_users',
        'pu',
        'pu.project_id = project.id AND pu.user_id = :userId',
        { userId: user.id },
      )
      .where('project.company_id = :companyId', { companyId: user.companyId })
      .andWhere('project.status = :status', { status: ProjectStatus.ACTIVE })
      .orderBy('project.name', 'ASC')
      .getManyAndCount();

    return { results, count };
  }

  async listAssignableActivities(
    query: AssignableActivitiesQuery,
    user: AuthUser,
  ) {
    const targetUserId = query.userId ?? user.id;

    // Whoever may log time for the person, on any day, sees what they can log.
    await this.teamVisibility.assertCanReadUser(targetUserId, user, {
      action: 'list',
      subject: 'projects',
    });

    const qb = this.projectActivityRepo
      .createQueryBuilder('pa')
      .innerJoinAndSelect('pa.project', 'project')
      .innerJoinAndSelect('pa.activity', 'activity')
      .leftJoinAndSelect('activity.category', 'category')
      .innerJoin(
        'project_users',
        'pu',
        'pu.project_id = project.id AND pu.user_id = :targetUserId',
        { targetUserId },
      )
      .where('pa.company_id = :companyId', { companyId: user.companyId })
      .andWhere('project.company_id = :companyId', {
        companyId: user.companyId,
      })
      .andWhere('pa.is_active = true')
      .andWhere('project.status = :projectStatus', {
        projectStatus: ProjectStatus.ACTIVE,
      })
      .andWhere('activity.status = :activityStatus', {
        activityStatus: ActivityStatus.ACTIVE,
      })
      .orderBy('project.name', 'ASC')
      .addOrderBy('activity.name', 'ASC');

    const isFormerMember =
      user.role === UserRole.MANAGER &&
      targetUserId !== user.id &&
      !(await this.teamVisibility.isUserInManagedTeams(targetUserId, user));
    if (isFormerMember) {
      this.keepProjectsWorkedInReach(qb, targetUserId, user);
    }

    const [results, count] = await qb
      .skip(pageOffset(query))
      .take(query.pageSize)
      .getManyAndCount();

    return { results, count };
  }

  /**
   * A manager logging for a former member of their team sees only the
   * projects the person has time or plans on during the days in it, so the
   * list tells nothing of the work they have joined since.
   */
  private keepProjectsWorkedInReach(
    qb: SelectQueryBuilder<ProjectActivity>,
    targetUserId: string,
    user: AuthUser,
  ): void {
    qb.andWhere((outer) => {
      const logged = outer
        .subQuery()
        .select('logged.project_id')
        .from(TimeLog, 'tl')
        .innerJoin(
          ProjectActivity,
          'logged',
          'logged.id = tl.project_activity_id',
        )
        .where('tl.user_id = :targetUserId')
        .andWhere('tl.company_id = :companyId');
      this.teamVisibility.applyUserVisibility(logged, 'tl.user_id', user, {
        onDays: { startColumn: 'tl.date' },
      });

      const planned = outer
        .subQuery()
        .select('pe.project_id')
        .from(PlanningEntry, 'pe')
        .where('pe.user_id = :targetUserId')
        .andWhere('pe.company_id = :companyId');
      this.teamVisibility.applyUserVisibility(planned, 'pe.user_id', user, {
        onDays: { startColumn: 'pe.date' },
      });

      return `(project.id IN ${logged.getQuery()} OR project.id IN ${planned.getQuery()})`;
    });
  }

  /**
   * The project's members, scoped to the caller and paginated. `count` is the
   * scoped count this list needs to page through; the project's true size is
   * on `GET /projects/:id`.
   */
  async listUsers(projectId: string, query: PaginationQuery, user: AuthUser) {
    const exists = await this.repo.exists({
      where: { id: projectId, companyId: user.companyId },
    });

    if (!exists) {
      throw new NotFoundException('Project not found');
    }

    const [results, count] = await this.scopedMembersQuery(projectId, user)
      .skip(pageOffset(query))
      .take(query.pageSize)
      .getManyAndCount();

    return { results, count };
  }
}
