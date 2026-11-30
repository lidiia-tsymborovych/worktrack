import { EntityManager } from 'typeorm';
import { ActCategory } from 'src/activity-categories/entities/activities-category.entity';
import { ActCategoryStatus } from 'src/activity-categories/enums/category-status.enum';

import { SeedData } from './seed-config';

export async function seedActivityCategories(
  manager: EntityManager,
  companyId: string,
  seed: SeedData,
) {
  const categoryRepo = manager.getRepository(ActCategory);

  for (const { name, status } of seed.categories) {
    const existing = await categoryRepo.findOneBy({ companyId, name });

    if (!existing) {
      await categoryRepo.save(
        categoryRepo.create({
          companyId,
          name,
          status: status ?? ActCategoryStatus.ACTIVE,
        }),
      );
    }
  }

  console.log(`✅ Activity categories seeded (${seed.categories.length})`);
}
