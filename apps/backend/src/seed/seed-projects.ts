import { EntityManager, In } from 'typeorm';
import { Project } from 'src/projects/entities/project.entity';
import { User } from 'src/users/entities/user.entity';
import { ProjectStatus } from 'src/projects/enums/project-status.enum';

import { SeedData } from './seed-config';

export async function seedProjects(
  manager: EntityManager,
  companyId: string,
  seed: SeedData,
) {
  const projectRepo = manager.getRepository(Project);
  const userRepo = manager.getRepository(User);

  for (const data of seed.projects) {
    const members = await userRepo.findBy({
      companyId,
      email: In(data.members),
    });

    let project = await projectRepo.findOne({
      where: { companyId, name: data.name },
      relations: {
        users: true,
      },
    });

    if (!project) {
      project = projectRepo.create({
        companyId,
        name: data.name,
        clientName: data.clientName,
        description: data.description,
        status: data.status ?? ProjectStatus.ACTIVE,
        users: members,
      });
    } else {
      project.users = members;
    }

    await projectRepo.save(project);
  }

  console.log(`✅ Projects seeded (${seed.projects.length})`);
}
