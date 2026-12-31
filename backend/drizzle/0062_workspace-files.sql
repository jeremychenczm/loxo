CREATE TABLE "resource_uses" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"resource_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"work_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"purpose" text,
	"first_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "resource_uses_once" UNIQUE NULLS NOT DISTINCT("work_id","resource_id","version","kind","purpose"),
	CONSTRAINT "resource_uses_kind" CHECK ("resource_uses"."kind" IN ('opened', 'used', 'published')),
	CONSTRAINT "resource_uses_purpose" CHECK (("resource_uses"."kind" = 'used') = ("resource_uses"."purpose" IS NOT NULL)),
	CONSTRAINT "resource_uses_version_positive" CHECK ("resource_uses"."version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "resource_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"resource_id" uuid NOT NULL,
	"number" integer NOT NULL,
	"files" jsonb NOT NULL,
	"total_size" integer NOT NULL,
	"commit" text NOT NULL,
	"ref" text NOT NULL,
	"note" text,
	"inputs" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"published_by" uuid,
	"published_by_connection" uuid,
	"published_in_work" uuid,
	"request_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "resource_versions_number_positive" CHECK ("resource_versions"."number" >= 1),
	CONSTRAINT "resource_versions_total_size" CHECK ("resource_versions"."total_size" >= 0)
);
--> statement-breakpoint
CREATE TABLE "shared_resources" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"latest_version" integer NOT NULL,
	"created_by" uuid,
	"created_by_connection" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "shared_resources_latest_version" CHECK ("shared_resources"."latest_version" >= 1)
);
--> statement-breakpoint
ALTER TABLE "resource_uses" ADD CONSTRAINT "resource_uses_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "resource_uses" ADD CONSTRAINT "resource_uses_resource_id_shared_resources_id_fk" FOREIGN KEY ("resource_id") REFERENCES "public"."shared_resources"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "resource_uses" ADD CONSTRAINT "resource_uses_work_id_project_works_id_fk" FOREIGN KEY ("work_id") REFERENCES "public"."project_works"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "resource_versions" ADD CONSTRAINT "resource_versions_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "resource_versions" ADD CONSTRAINT "resource_versions_resource_id_shared_resources_id_fk" FOREIGN KEY ("resource_id") REFERENCES "public"."shared_resources"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "resource_versions" ADD CONSTRAINT "resource_versions_published_by_users_id_fk" FOREIGN KEY ("published_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "resource_versions" ADD CONSTRAINT "resource_versions_published_by_connection_agent_connections_id_fk" FOREIGN KEY ("published_by_connection") REFERENCES "public"."agent_connections"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "resource_versions" ADD CONSTRAINT "resource_versions_published_in_work_project_works_id_fk" FOREIGN KEY ("published_in_work") REFERENCES "public"."project_works"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shared_resources" ADD CONSTRAINT "shared_resources_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shared_resources" ADD CONSTRAINT "shared_resources_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shared_resources" ADD CONSTRAINT "shared_resources_created_by_connection_agent_connections_id_fk" FOREIGN KEY ("created_by_connection") REFERENCES "public"."agent_connections"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "resource_uses_resource" ON "resource_uses" USING btree ("resource_id");--> statement-breakpoint
CREATE UNIQUE INDEX "resource_versions_number" ON "resource_versions" USING btree ("resource_id","number");--> statement-breakpoint
CREATE INDEX "resource_versions_project" ON "resource_versions" USING btree ("project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "shared_resources_name" ON "shared_resources" USING btree ("project_id","name");