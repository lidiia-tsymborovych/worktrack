import { Logger, Module, OnApplicationShutdown } from '@nestjs/common';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { UsersModule } from './users/users.module';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ProjectsModule } from './projects/projects.module';
import { TimeLogsModule } from './time-logs/time-logs.module';
import { AuthModule } from './auth/auth.module';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { ActivitiesModule } from './activities/activities.module';
import { ActCategoriesModule } from './activity-categories/activity-categories.module';
import { PlanningModule } from './planning/planning.module';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { envValidationSchema } from './config/env.validation';
import {
  databaseConnectionOptions,
  readValidatedConfig,
} from './config/database.options';
import { ScheduleModule } from '@nestjs/schedule';
import { CompaniesModule } from './companies/companies.module';
import { TeamsModule } from './teams/teams.module';
import appConfig from './config/app.config';
import authConfig from './config/auth.config';
import mailConfig from './config/mail.config';
import { InvitationsModule } from './invitations/invitations.module';
import { NotificationsModule } from './notifications/notifications.module';
import { OnboardingModule } from './onboarding/onboarding.module';
import { AbsencesModule } from './absences/absences.module';
import { CapacityModule } from './capacity/capacity.module';
import { PeopleReportModule } from './reporting/people/people-report.module';
import { HealthModule } from './health/health.module';
import { DemoModule } from './demo/demo.module';
import { createRateLimitOptions } from './auth/rate-limit/rate-limit.options';
import { AuthPolicyService } from './auth/services/auth-policy.service';
import { TokenService } from './auth/services/token.service';
import { AccessGuard, RolesGuard } from './auth/guards';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      load: [appConfig, authConfig, mailConfig],
      validationSchema: envValidationSchema,
    }),

    ThrottlerModule.forRootAsync({
      imports: [AuthModule],
      inject: [TokenService, AuthPolicyService, Reflector],
      useFactory: createRateLimitOptions,
    }),

    ScheduleModule.forRoot(),

    TypeOrmModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        ...databaseConnectionOptions(readValidatedConfig(config)),
        autoLoadEntities: true,
      }),
    }),
    UsersModule,
    ProjectsModule,
    TimeLogsModule,
    AuthModule,
    ActivitiesModule,
    ActCategoriesModule,
    PlanningModule,
    CompaniesModule,
    TeamsModule,
    InvitationsModule,
    NotificationsModule,
    OnboardingModule,
    AbsencesModule,
    CapacityModule,
    PeopleReportModule,
    HealthModule,
    DemoModule,
  ],

  providers: [
    // In this order: the rate limit, then the session, then the role.
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
    {
      provide: APP_GUARD,
      useClass: AccessGuard,
    },
    {
      provide: APP_GUARD,
      useClass: RolesGuard,
    },
  ],
})
export class AppModule implements OnApplicationShutdown {
  // By now the requests in flight have finished; the database pool closes
  // next. A plain `close()` (the tests) passes no signal and logs nothing.
  onApplicationShutdown(signal?: string) {
    if (!signal) return;

    new Logger(AppModule.name).log(
      `${signal}: requests finished, closing the database`,
    );
  }
}
