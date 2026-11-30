import {
  applyDecorators,
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  SetMetadata,
  UseGuards,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { DataSource, IsNull, Not } from 'typeorm';

import type { AuthContext } from 'src/auth/auth-strategies/types';
import { Company } from 'src/companies/entities/company.entity';

const NOT_IN_DEMO = 'demo:not-in-demo';

@Injectable()
export class NotInDemoGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly dataSource: DataSource,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const reason = this.reflector.get<string | undefined>(
      NOT_IN_DEMO,
      context.getHandler(),
    );
    const { authContext } = context
      .switchToHttp()
      .getRequest<{ authContext?: AuthContext }>();

    if (!reason || !authContext) return true;

    const isDemo = await this.dataSource.getRepository(Company).exists({
      where: {
        id: authContext.user.companyId,
        demoExpiresAt: Not(IsNull()),
      },
    });

    if (isDemo) throw new ForbiddenException(reason);

    return true;
  }
}

/**
 * Refuses the route to anyone in a demo company, answering with `reason`.
 * Place it under any other `@UseGuards`, so it runs before them: a guard that
 * redirects (Google) would otherwise leave first.
 */
export const NotInDemo = (reason: string) =>
  applyDecorators(SetMetadata(NOT_IN_DEMO, reason), UseGuards(NotInDemoGuard));
