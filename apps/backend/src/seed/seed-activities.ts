import { EntityManager } from 'typeorm';
import { Activity } from 'src/activities/entities/activity.entity';
import { ActCategory } from 'src/activity-categories/entities/activities-category.entity';
import { ActivityStatus } from 'src/activities/enums/activity-status.enum';

import { SeedData } from './seed-config';

export async function seedActivities(
  manager: EntityManager,
  companyId: string,
  seed: SeedData,
) {
  const activityRepo = manager.getRepository(Activity);
  const categories = await manager
    .getRepository(ActCategory)
    .findBy({ companyId });

  for (const item of seed.activities) {
    const category = categories.find((c) => c.name === item.category);

    if (!category) {
      throw new Error(`Activity category "${item.category}" not found`);
    }

    // Names are unique per company, whatever the category.
    const existing = await activityRepo.findOneBy({
      companyId,
      name: item.name,
    });

    if (!existing) {
      await activityRepo.save(
        activityRepo.create({
          companyId,
          categoryId: category.id,
          name: item.name,
          defaultBillable: item.billable,
          status: item.status ?? ActivityStatus.ACTIVE,
        }),
      );
    }
  }

  console.log(`✅ Activities seeded (${seed.activities.length})`);
}
