import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToMany,
  ManyToOne,
  OneToMany,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import { Project } from 'src/projects/entities/project.entity';
import { Company } from 'src/companies/entities/company.entity';
import { TeamMembership } from 'src/teams/entities/team-membership.entity';
import { TimeLog } from 'src/time-logs/entities/time-log.entity';
import { Absence } from 'src/absences/entities/absence.entity';
import { UserCapacity } from 'src/capacity/entities/user-capacity.entity';
import { PlanningEntry } from 'src/planning/entities/planning-entry.entity';
import { UserRole, UserStatus } from '../enums/user-role.enum';

@Entity('users')
@Index('IDX_users_company_id', ['companyId'])
@Index('UQ_users_google_id', ['googleId'], {
  unique: true,
  where: 'google_id IS NOT NULL',
})
export class User {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({
    type: 'uuid',
    name: 'company_id',
    nullable: false,
  })
  companyId!: string;

  @Column({
    type: 'enum',
    enum: UserRole,
    enumName: 'user_role_enum',
    default: UserRole.EMPLOYEE,
  })
  role!: UserRole;

  @Column({
    type: 'enum',
    enum: UserStatus,
    enumName: 'user_status_enum',
    default: UserStatus.ACTIVE,
  })
  status!: UserStatus;

  /** When the owner deactivated them; null while active. Their days follow `lastWorkingDay`. */
  @Column({
    type: 'timestamp with time zone',
    name: 'deactivated_at',
    nullable: true,
  })
  deactivatedAt!: Date | null;

  /** While deactivated, their last working day: nothing is expected or recorded after it. */
  @Column({ type: 'date', name: 'last_working_day', nullable: true })
  lastWorkingDay!: string | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  position?: string;

  @Column({ type: 'varchar', length: 255, nullable: true })
  avatarUrl?: string;

  @Column({ type: 'varchar', length: 255, nullable: false })
  firstName!: string;

  @Column({ type: 'varchar', length: 255, nullable: false })
  lastName!: string;

  @Column({ type: 'varchar', length: 255, nullable: false, unique: true })
  email!: string;

  @Column({
    type: 'varchar',
    length: 255,
    name: 'password_hash',
    nullable: true,
  })
  passwordHash!: string | null;

  @Column({
    type: 'varchar',
    length: 255,
    name: 'google_id',
    nullable: true,
  })
  googleId!: string | null;

  @CreateDateColumn({ type: 'timestamp with time zone', name: 'created_at' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamp with time zone', name: 'updated_at' })
  updatedAt!: Date;

  // ==========================================
  // RELATIONS
  // ==========================================

  @ManyToOne(() => Company, (company) => company.users, {
    onDelete: 'CASCADE',
    nullable: false,
  })
  @JoinColumn({ name: 'company_id' })
  company!: Company;

  @OneToMany(() => TeamMembership, (membership) => membership.user, {
    cascade: false,
  })
  teamMemberships!: TeamMembership[];

  @OneToMany(() => TimeLog, (timeLog) => timeLog.user, {
    cascade: false,
  })
  timeLogs!: TimeLog[];

  @OneToMany(() => PlanningEntry, (planning) => planning.user, {
    cascade: false,
  })
  planningEntries!: PlanningEntry[];

  @OneToMany(() => UserCapacity, (capacity) => capacity.user, {
    cascade: false,
  })
  capacities!: UserCapacity[];

  @OneToMany(() => Absence, (absence) => absence.user, {
    cascade: false,
  })
  absences!: Absence[];

  // The junction's user FK, as the schema has it: TypeORM 1 would otherwise
  // default it to CASCADE, where 0.3 left it NO ACTION.
  @ManyToMany(() => Project, (project) => project.users, {
    onDelete: 'NO ACTION',
    onUpdate: 'NO ACTION',
  })
  projects?: Project[];

  // Not a column — the active projects count, filled in by the people list.
  projectsCount?: number;
}
