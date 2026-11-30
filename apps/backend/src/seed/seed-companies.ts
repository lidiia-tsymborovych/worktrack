import { EntityManager } from 'typeorm';
import { Company } from 'src/companies/entities/company.entity';
import { CompanyStatus } from 'src/companies/enums/company-status.enum';

import { SeedData } from './seed-config';

export async function seedCompanies(
  manager: EntityManager,
  seed: SeedData,
): Promise<string> {
  const companyRepo = manager.getRepository(Company);

  let company = await companyRepo.findOneBy({ slug: seed.company.slug });

  if (!company) {
    company = await companyRepo.save(
      companyRepo.create({ ...seed.company, status: CompanyStatus.ACTIVE }),
    );
    console.log(`✅ Company "${seed.company.companyName}" created`);
  } else {
    console.log(`✅ Company "${seed.company.companyName}" already exists`);
  }

  return company.id;
}
