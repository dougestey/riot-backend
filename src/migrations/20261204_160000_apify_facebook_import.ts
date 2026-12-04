import { MigrateUpArgs, MigrateDownArgs, sql } from '@payloadcms/db-postgres'

export async function up({ db }: MigrateUpArgs): Promise<void> {
  await db.execute(sql`
   ALTER TYPE "public"."enum_payload_jobs_task_slug" ADD VALUE IF NOT EXISTS 'importApifyRun';
  ALTER TYPE "public"."enum_payload_jobs_log_task_slug" ADD VALUE IF NOT EXISTS 'importApifyRun';
  ALTER TABLE "cities" ADD COLUMN "apify_label" varchar;
  ALTER TABLE "events" ADD COLUMN "location_text" varchar;
  CREATE UNIQUE INDEX "cities_apify_label_idx" ON "cities" USING btree ("apify_label");`)
}

export async function down({ db }: MigrateDownArgs): Promise<void> {
  await db.execute(sql`
   DROP INDEX "cities_apify_label_idx";
  ALTER TABLE "cities" DROP COLUMN "apify_label";
  ALTER TABLE "events" DROP COLUMN "location_text";`)
}
