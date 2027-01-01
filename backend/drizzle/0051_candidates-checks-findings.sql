CREATE TABLE "candidates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"task_id" uuid NOT NULL,
	"op_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"cycle" integer NOT NULL,
	"round" integer NOT NULL,
	"commit" text NOT NULL,
	"tree_id" text NOT NULL,
	"checks_digest" text NOT NULL,
	"plan_hash" text,
	"status" text DEFAULT 'checking' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "check_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"task_id" uuid NOT NULL,
	"candidate_id" uuid NOT NULL,
	"op_id" uuid NOT NULL,
	"name" text NOT NULL,
	"command" text NOT NULL,
	"reuse_key" text NOT NULL,
	"status" text NOT NULL,
	"exit_code" integer,
	"duration_ms" integer NOT NULL,
	"log" text DEFAULT '' NOT NULL,
	"log_truncated" boolean DEFAULT false NOT NULL,
	"reused_from" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "findings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"task_id" uuid NOT NULL,
	"cycle" integer NOT NULL,
	"candidate_id" uuid,
	"source" text NOT NULL,
	"check_run_id" uuid,
	"dispatch_id" uuid,
	"author_agent_id" uuid,
	"package_key" text,
	"severity" text NOT NULL,
	"title" text NOT NULL,
	"body" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"triage_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "candidates" ADD CONSTRAINT "candidates_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "candidates" ADD CONSTRAINT "candidates_op_id_platform_ops_id_fk" FOREIGN KEY ("op_id") REFERENCES "public"."platform_ops"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "check_runs" ADD CONSTRAINT "check_runs_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "check_runs" ADD CONSTRAINT "check_runs_candidate_id_candidates_id_fk" FOREIGN KEY ("candidate_id") REFERENCES "public"."candidates"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "check_runs" ADD CONSTRAINT "check_runs_op_id_platform_ops_id_fk" FOREIGN KEY ("op_id") REFERENCES "public"."platform_ops"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "check_runs" ADD CONSTRAINT "check_runs_reused_from_check_runs_id_fk" FOREIGN KEY ("reused_from") REFERENCES "public"."check_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "findings" ADD CONSTRAINT "findings_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "findings" ADD CONSTRAINT "findings_candidate_id_candidates_id_fk" FOREIGN KEY ("candidate_id") REFERENCES "public"."candidates"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "findings" ADD CONSTRAINT "findings_check_run_id_check_runs_id_fk" FOREIGN KEY ("check_run_id") REFERENCES "public"."check_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "findings" ADD CONSTRAINT "findings_dispatch_id_dispatches_id_fk" FOREIGN KEY ("dispatch_id") REFERENCES "public"."dispatches"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "findings" ADD CONSTRAINT "findings_author_agent_id_agents_id_fk" FOREIGN KEY ("author_agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "candidates_version" ON "candidates" USING btree ("task_id","version");--> statement-breakpoint
CREATE UNIQUE INDEX "candidates_op" ON "candidates" USING btree ("op_id");--> statement-breakpoint
CREATE UNIQUE INDEX "check_runs_candidate_name" ON "check_runs" USING btree ("candidate_id","name");--> statement-breakpoint
CREATE INDEX "check_runs_reuse" ON "check_runs" USING btree ("task_id","reuse_key");--> statement-breakpoint
CREATE UNIQUE INDEX "findings_check_run" ON "findings" USING btree ("check_run_id");--> statement-breakpoint
CREATE INDEX "findings_task_status" ON "findings" USING btree ("task_id","status");