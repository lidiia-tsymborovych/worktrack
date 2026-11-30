import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, In, Not, Repository } from 'typeorm';
import { sameName } from 'src/lib/utils/same-name.util';
import type { AuthUser } from 'src/auth/auth-strategies/types';
import { ActCategory } from './entities/activities-category.entity';
import { ActivityCategoryPayload } from './dtos/activities-category-payload.dto';
import { ActivityCategoriesQuery } from './dtos/activities-categories-query.dto';
import { ActCategoryStatus } from './enums/category-status.enum';
import { ArchivedActivitiesAction } from './enums/archived-activities-action.enum';
import { RestoreCategoryPayload } from './dtos/restore-category-payload.dto';
import { isDatabaseConflictError } from 'src/lib/utils/is-db-conflict-error';
import { andWhereAnyContains } from 'src/lib/utils/contains-text.util';
import { orderByName } from 'src/lib/utils/order-by-name.util';
import { Activity } from 'src/activities/entities/activity.entity';
import { ActivityStatus } from 'src/activities/enums/activity-status.enum';
import {
  findOfferingProjects,
  OfferingProject,
} from 'src/activities/offering-projects';
import { ProjectActivity } from 'src/projects/entities/project-activity.entity';
import { ArchiveCategoryPayload } from './dtos/archive-category-payload.dto';
import { ActiveActivitiesAction } from './enums/active-activities-action.enum';
import { UserRole } from 'src/users/enums/user-role.enum';
import { pageOffset } from 'src/lib/dtos/pagination-query.dto';

type CategoryImpactActivity = {
  id: string;
  name: string;
  projects: OfferingProject[];
};

type CategoryActivity = Activity & { projectsCount?: number };

type CategoryListItem = ActCategory & {
  firstActivities: Pick<Activity, 'id' | 'name'>[];
  onProjectsCount?: number;
};

/** How many active activities a category's row names before "+N". */
const FIRST_ACTIVITIES_SHOWN = 3;

const isDefined = <T>(value: T | undefined): value is T => value !== undefined;

const sortedNames = (activities: Activity[]) =>
  activities
    .map((activity) => activity.name)
    .sort((a, b) => a.localeCompare(b))
    .join(', ');

const assertAssignable = (category: ActCategory) => {
  if (category.status === ActCategoryStatus.ARCHIVED) {
    throw new BadRequestException(
      `Category "${category.name}" is archived and cannot be assigned`,
    );
  }
};

@Injectable()
export class ActCategoriesService {
  constructor(
    @InjectRepository(ActCategory)
    private readonly repo: Repository<ActCategory>,
    private readonly dataSource: DataSource,
  ) {}

  private async assertUniqueName(
    companyId: string,
    name: string,
    excludeId?: string,
    manager: EntityManager = this.repo.manager,
  ): Promise<void> {
    const exists = await manager.exists(ActCategory, {
      where: {
        companyId,
        name: sameName(name),
        ...(excludeId ? { id: Not(excludeId) } : {}),
      },
    });

    if (exists) {
      throw new ConflictException(
        `Category "${name}" already exists in this company`,
      );
    }
  }

  async findRaw(id: string, companyId: string): Promise<ActCategory> {
    const category = await this.repo.findOne({
      where: { id, companyId },
    });

    if (!category) {
      throw new NotFoundException('Activity category not found');
    }

    return category;
  }

  async findLocked(
    id: string,
    companyId: string,
    manager: EntityManager,
    mode: 'pessimistic_read' | 'pessimistic_write' = 'pessimistic_read',
  ): Promise<ActCategory> {
    const category = await manager.findOne(ActCategory, {
      where: { id, companyId },
      lock: { mode },
    });

    if (!category) {
      throw new NotFoundException('Activity category not found');
    }

    return category;
  }

  async findActiveOnly(
    id: string,
    companyId: string,
    manager: EntityManager,
  ): Promise<ActCategory> {
    const category = await this.findLocked(id, companyId, manager);
    assertAssignable(category);

    return category;
  }

  async getDetails(
    id: string,
    user: AuthUser,
  ): Promise<
    Omit<ActCategory, 'activities'> & { activities: CategoryActivity[] }
  > {
    const category = await this.repo.findOne({
      where: { id, companyId: user.companyId },
      relations: { activities: true },
      order: { activities: { name: 'ASC' } },
    });

    if (!category) {
      throw new NotFoundException('Activity category not found');
    }

    const activityIds = category.activities.map((activity) => activity.id);
    const offeringProjects = await this.findOfferingProjectsFor(
      user,
      activityIds,
    );

    return {
      ...category,
      activities: category.activities.map((activity) => ({
        ...activity,
        ...(offeringProjects && {
          projectsCount: offeringProjects.get(activity.id)?.length ?? 0,
        }),
      })),
    };
  }

  async list(user: AuthUser, query: ActivityCategoriesQuery) {
    const qb = this.repo
      .createQueryBuilder('category')
      .where('category.companyId = :companyId', {
        companyId: user.companyId,
      });

    if (query.status) {
      qb.andWhere('category.status = :status', { status: query.status });
    }

    if (query.search) {
      andWhereAnyContains(qb, ['category.name'], query.search);
    }

    const [categories, count] = await orderByName(
      qb,
      ['category.name'],
      'category.id',
    )
      .skip(pageOffset(query))
      .take(query.pageSize)
      .getManyAndCount();

    return { results: await this.withActivitySummary(categories, user), count };
  }

  /** How many active activities it has, the first few, and how many of them a project offers. */
  private async withActivitySummary(
    categories: ActCategory[],
    user: AuthUser,
  ): Promise<CategoryListItem[]> {
    if (!categories.length) return [];

    const activities = await this.dataSource.getRepository(Activity).find({
      select: { id: true, name: true, categoryId: true },
      where: {
        companyId: user.companyId,
        categoryId: In(categories.map((category) => category.id)),
        status: ActivityStatus.ACTIVE,
      },
      order: { name: 'ASC' },
    });
    const offeringProjects = await this.findOfferingProjectsFor(
      user,
      activities.map((activity) => activity.id),
    );

    return categories.map((category) => {
      const own = activities.filter(
        (activity) => activity.categoryId === category.id,
      );

      return {
        ...category,
        activitiesCount: own.length,
        firstActivities: own
          .slice(0, FIRST_ACTIVITIES_SHOWN)
          .map(({ id, name }) => ({ id, name })),
        ...(offeringProjects && {
          onProjectsCount: own.filter(
            (activity) => offeringProjects.get(activity.id)?.length,
          ).length,
        }),
      };
    });
  }

  // An employee sees only their own projects, so they get no project counts.
  private findOfferingProjectsFor(user: AuthUser, activityIds: string[]) {
    if (user.role === UserRole.EMPLOYEE) return Promise.resolve(null);

    return findOfferingProjects(
      this.dataSource.getRepository(ProjectActivity),
      user.companyId,
      activityIds,
    );
  }

  async create(
    payload: ActivityCategoryPayload,
    companyId: string,
  ): Promise<ActCategory> {
    await this.assertUniqueName(companyId, payload.name);

    const category = this.repo.create({
      companyId,
      name: payload.name,
      status: ActCategoryStatus.ACTIVE,
    });

    try {
      return await this.repo.save(category);
    } catch (error: unknown) {
      if (isDatabaseConflictError(error)) {
        throw new ConflictException(
          `Category "${payload.name}" already exists in this company`,
        );
      }
      throw error;
    }
  }

  async update(
    id: string,
    payload: ActivityCategoryPayload,
    companyId: string,
  ): Promise<ActCategory> {
    return this.dataSource.transaction(async (manager) => {
      const category = await this.findLocked(
        id,
        companyId,
        manager,
        'pessimistic_write',
      );

      if (category.status === ActCategoryStatus.ARCHIVED) {
        throw new BadRequestException('An archived category cannot be changed');
      }

      if (payload.name !== category.name) {
        await this.assertUniqueName(companyId, payload.name, id, manager);
        category.name = payload.name;
      }

      try {
        return await manager.save(category);
      } catch (error: unknown) {
        if (isDatabaseConflictError(error)) {
          throw new ConflictException(
            `Category "${payload.name}" already exists in this company`,
          );
        }
        throw error;
      }
    });
  }

  async getArchiveImpact(
    id: string,
    companyId: string,
  ): Promise<{ activities: CategoryImpactActivity[] }> {
    const category = await this.findRaw(id, companyId);

    if (category.status === ActCategoryStatus.ARCHIVED) {
      throw new BadRequestException('Category is already archived');
    }

    const activities = await this.dataSource.getRepository(Activity).find({
      where: { companyId, categoryId: id, status: ActivityStatus.ACTIVE },
      order: { name: 'ASC' },
    });

    const activityIds = activities.map((activity) => activity.id);
    const projectsByActivity = await findOfferingProjects(
      this.dataSource.getRepository(ProjectActivity),
      companyId,
      activityIds,
    );

    return {
      activities: activities.map((activity) => ({
        id: activity.id,
        name: activity.name,
        projects: projectsByActivity.get(activity.id) ?? [],
      })),
    };
  }

  /** An active activity is never in an archived category. */
  async archive(
    id: string,
    companyId: string,
    payload: ArchiveCategoryPayload = {},
  ): Promise<ActCategory> {
    return this.dataSource.transaction(async (manager) => {
      // Categories are locked before activities, and two in id order, as every
      // change to an activity's category does, so none of them can deadlock.
      const targetId =
        payload.activities === ActiveActivitiesAction.MOVE &&
        payload.moveToCategoryId !== id
          ? payload.moveToCategoryId
          : undefined;
      const locked = new Map<string, ActCategory>();

      for (const categoryId of [id, targetId].filter(isDefined).sort()) {
        const mode =
          categoryId === id ? 'pessimistic_write' : 'pessimistic_read';
        locked.set(
          categoryId,
          await this.findLocked(categoryId, companyId, manager, mode),
        );
      }

      const category = locked.get(id)!;

      if (category.status === ActCategoryStatus.ARCHIVED) {
        throw new BadRequestException('Category is already archived');
      }

      // Locked so none changes while they are moved or archived.
      const activeActivities = await manager.find(Activity, {
        where: { companyId, categoryId: id, status: ActivityStatus.ACTIVE },
        order: { id: 'ASC' },
        lock: { mode: 'pessimistic_write' },
      });

      if (activeActivities.length) {
        await this.moveOrArchiveActivities(
          category,
          activeActivities,
          payload,
          targetId ? locked.get(targetId) : undefined,
          manager,
        );
      }

      category.status = ActCategoryStatus.ARCHIVED;
      return manager.save(category);
    });
  }

  private async moveOrArchiveActivities(
    category: ActCategory,
    activities: Activity[],
    payload: ArchiveCategoryPayload,
    target: ActCategory | undefined,
    manager: EntityManager,
  ): Promise<void> {
    const ids = activities.map((activity) => activity.id);

    if (payload.activities === ActiveActivitiesAction.MOVE) {
      if (!target) {
        throw new BadRequestException(
          'Choose another category to move the activities to',
        );
      }

      assertAssignable(target);
      await manager.update(
        Activity,
        { id: In(ids) },
        { categoryId: target.id },
      );
      return;
    }

    if (payload.activities === ActiveActivitiesAction.ARCHIVE) {
      await manager.update(
        Activity,
        { id: In(ids) },
        { status: ActivityStatus.ARCHIVED },
      );
      return;
    }

    const names = sortedNames(activities);
    throw new ConflictException(
      `Category "${category.name}" still has active activities: ${names}. Move them to another category or archive them first.`,
    );
  }

  /** RESTORE brings back all its archived activities: nothing records which were archived with it. */
  async unarchive(
    id: string,
    companyId: string,
    payload: RestoreCategoryPayload = {},
  ): Promise<ActCategory> {
    return this.dataSource.transaction(async (manager) => {
      const category = await this.findLocked(
        id,
        companyId,
        manager,
        'pessimistic_write',
      );

      if (category.status === ActCategoryStatus.ACTIVE) {
        throw new BadRequestException('Category is already active');
      }

      category.status = ActCategoryStatus.ACTIVE;
      const restored = await manager.save(category);

      if (payload.activities === ArchivedActivitiesAction.RESTORE) {
        await manager.update(
          Activity,
          { companyId, categoryId: id, status: ActivityStatus.ARCHIVED },
          { status: ActivityStatus.ACTIVE },
        );
      }

      return restored;
    });
  }
}
