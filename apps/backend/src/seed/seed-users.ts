import { EntityManager } from 'typeorm';
import { User } from 'src/users/entities/user.entity';
import { UserStatus } from 'src/users/enums/user-role.enum';
import { UserCapacity } from 'src/capacity/entities/user-capacity.entity';
import { addDays } from 'src/capacity/working-days.util';

import {
  ACCOUNTS_CREATED_AT,
  CAPACITY_VALID_FROM,
  SeedData,
} from './seed-config';

export async function seedUsers(
  manager: EntityManager,
  companyId: string,
  seed: SeedData,
  passwordHash: string | null,
) {
  const userRepo = manager.getRepository(User);
  const capacityRepo = manager.getRepository(UserCapacity);
  const defaultMinutesPerWeek = seed.company.standardWorkHoursPerDay * 60 * 5;

  for (const data of seed.users) {
    const existing = await userRepo.findOneBy({ companyId, email: data.email });

    if (existing) continue;

    const user = await userRepo.save(
      userRepo.create({
        companyId,
        email: data.email,
        firstName: data.firstName,
        lastName: data.lastName,
        role: data.role,
        position: data.position,
        passwordHash,
        status: data.status ?? UserStatus.ACTIVE,
        deactivatedAt: data.lastWorkingDay
          ? new Date(`${addDays(data.lastWorkingDay, 1)}T09:00:00Z`)
          : null,
        lastWorkingDay: data.lastWorkingDay ?? null,
        createdAt: data.joinedOn
          ? new Date(`${data.joinedOn}T00:00:00Z`)
          : ACCOUNTS_CREATED_AT,
      }),
    );

    // Only people who differ from the company default need a row.
    const minutesPerWeek = data.capacityHoursPerWeek * 60;
    if (minutesPerWeek !== defaultMinutesPerWeek) {
      await capacityRepo.save(
        capacityRepo.create({
          companyId,
          userId: user.id,
          validFrom: CAPACITY_VALID_FROM,
          minutesPerWeek,
        }),
      );
    }

    if (data.capacityFrom) {
      await capacityRepo.save(
        capacityRepo.create({
          companyId,
          userId: user.id,
          validFrom: data.capacityFrom.validFrom,
          minutesPerWeek: data.capacityFrom.hoursPerWeek * 60,
        }),
      );
    }
  }

  console.log(`✅ Users seeded (${seed.users.length})`);
}
