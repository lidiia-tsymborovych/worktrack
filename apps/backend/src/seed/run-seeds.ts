import 'reflect-metadata';
import { AppDataSource } from 'src/data-source';
import { hashPassword } from 'src/lib/utils/hash-password.util';

import { buildSeedData, readSeedOptions } from './seed-config';
import { assertLocalDatabase } from './seed-guard';
import { seedCompanies } from './seed-companies';
import { seedUsers } from './seed-users';
import { seedActivityCategories } from './seed-activity-categories';
import { seedActivities } from './seed-activities';
import { seedProjects } from './seed-projects';
import { seedProjectActivities } from './seed-project-activities';
import { seedTeams } from './seed-teams';
import { seedReportHistory } from './seed-history';
import { writeCredentialsFile } from './write-credentials';

const options = readSeedOptions();
const seed = buildSeedData(options);

async function run() {
  try {
    assertLocalDatabase((key) => process.env[key]);

    console.log(
      `🌱 Seeding "${seed.company.companyName}" for ${seed.today}${options.includeTestCases ? ', with the test-only cases' : ''}...`,
    );
    // Errors only, so the logins printed at the end stay on screen. A list,
    // because TypeORM ignores `logging: false` here.
    AppDataSource.setOptions({ logging: ['error', 'warn'] });
    await AppDataSource.initialize();

    const manager = AppDataSource.manager;
    const companyId = await seedCompanies(manager, seed);

    await seedUsers(
      manager,
      companyId,
      seed,
      await hashPassword(options.password),
    );
    await seedActivityCategories(manager, companyId, seed);
    await seedActivities(manager, companyId, seed);
    await seedProjects(manager, companyId, seed);
    await seedProjectActivities(manager, companyId, seed);
    await seedTeams(manager, companyId, seed);
    await seedReportHistory(manager, companyId, seed);

    const file = writeCredentialsFile(seed, options.password);

    console.log('\n🚀 Done.');
    console.log(`   Owner:    ${seed.ownerEmail}`);
    console.log(`   Password: ${options.password}`);
    console.log(`   All logins: ${file}\n`);
  } catch (error) {
    console.error('❌ Seeding Failed:', error);
    process.exit(1);
  } finally {
    if (AppDataSource.isInitialized) {
      await AppDataSource.destroy();
    }
  }
}

void run();
