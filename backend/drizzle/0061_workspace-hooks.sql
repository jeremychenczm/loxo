CREATE TABLE "session_deliveries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"session_id" uuid NOT NULL,
	"parts" jsonb NOT NULL,
	"decisions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"through_seq" bigint,
	"chars" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "session_deliveries_chars" CHECK ("session_deliveries"."chars" >= 0)
);
--> statement-breakpoint
CREATE TABLE "work_paths" (
	"work_id" uuid NOT NULL,
	"path_key" text NOT NULL,
	"path" text NOT NULL,
	"edits" integer DEFAULT 1 NOT NULL,
	"first_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "work_paths_pkey" PRIMARY KEY("work_id","path_key")
);
--> statement-breakpoint
ALTER TABLE "project_works" ADD COLUMN "last_commit" text;--> statement-breakpoint
ALTER TABLE "project_works" ADD COLUMN "seen_seq" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
UPDATE "project_works" SET "seen_seq" = "projects"."last_seq" FROM "projects" WHERE "projects"."id" = "project_works"."project_id";--> statement-breakpoint
ALTER TABLE "session_deliveries" ADD CONSTRAINT "session_deliveries_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "session_deliveries" ADD CONSTRAINT "session_deliveries_session_id_agent_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."agent_sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_paths" ADD CONSTRAINT "work_paths_work_id_project_works_id_fk" FOREIGN KEY ("work_id") REFERENCES "public"."project_works"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "session_deliveries_session" ON "session_deliveries" USING btree ("session_id");