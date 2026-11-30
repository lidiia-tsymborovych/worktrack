import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddCompanyDemoExpiresAt1796100000000 implements MigrationInterface {
  name = 'AddCompanyDemoExpiresAt1796100000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "companies" ADD "demo_expires_at" TIMESTAMP WITH TIME ZONE`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "companies" DROP COLUMN "demo_expires_at"`,
    );
  }
}
