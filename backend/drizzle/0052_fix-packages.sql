ALTER TABLE "findings" ADD COLUMN "ordinal" integer;--> statement-breakpoint
ALTER TABLE "work_packages" ADD COLUMN "cycle" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "work_packages" ADD COLUMN "finding_ids" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "findings_report_item" ON "findings" USING btree ("dispatch_id","ordinal");