CREATE TABLE "project_goals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"number" integer NOT NULL,
	"text" text NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"based_on" integer,
	"proposed_by" uuid,
	"proposed_by_connection" uuid,
	"proposed_in_work" uuid,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_goals_status" CHECK ("project_goals"."status" IN ('draft', 'active', 'superseded', 'withdrawn')),
	CONSTRAINT "project_goals_number_positive" CHECK ("project_goals"."number" >= 1)
);
--> statement-breakpoint
CREATE TABLE "project_works" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"branch" text NOT NULL,
	"summary" text,
	"plan" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"waiting_for" text,
	"result" text,
	"version" integer DEFAULT 1 NOT NULL,
	"has_sessions" boolean DEFAULT false NOT NULL,
	"last_activity_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	"ended_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_works_version" CHECK ("project_works"."version" >= 1)
);
--> statement-breakpoint
ALTER TABLE "agent_sessions" ADD COLUMN "work_id" uuid;--> statement-breakpoint
ALTER TABLE "agent_sessions" ADD COLUMN "branch" text;--> statement-breakpoint
ALTER TABLE "agent_sessions" ADD COLUMN "turn_state" text DEFAULT 'idle' NOT NULL;--> statement-breakpoint
ALTER TABLE "project_goals" ADD CONSTRAINT "project_goals_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_goals" ADD CONSTRAINT "project_goals_proposed_by_users_id_fk" FOREIGN KEY ("proposed_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_goals" ADD CONSTRAINT "project_goals_proposed_by_connection_agent_connections_id_fk" FOREIGN KEY ("proposed_by_connection") REFERENCES "public"."agent_connections"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_goals" ADD CONSTRAINT "project_goals_proposed_in_work_project_works_id_fk" FOREIGN KEY ("proposed_in_work") REFERENCES "public"."project_works"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_goals" ADD CONSTRAINT "project_goals_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_works" ADD CONSTRAINT "project_works_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_works" ADD CONSTRAINT "project_works_connection_id_agent_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."agent_connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_works" ADD CONSTRAINT "project_works_ended_by_users_id_fk" FOREIGN KEY ("ended_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "project_goals_number" ON "project_goals" USING btree ("project_id","number");--> statement-breakpoint
CREATE UNIQUE INDEX "project_goals_one_active" ON "project_goals" USING btree ("project_id") WHERE "project_goals"."status" = 'active';--> statement-breakpoint
CREATE UNIQUE INDEX "project_works_open_branch" ON "project_works" USING btree ("connection_id","branch") WHERE "project_works"."ended_at" IS NULL;--> statement-breakpoint
CREATE INDEX "project_works_project" ON "project_works" USING btree ("project_id");--> statement-breakpoint
ALTER TABLE "agent_sessions" ADD CONSTRAINT "agent_sessions_work_id_project_works_id_fk" FOREIGN KEY ("work_id") REFERENCES "public"."project_works"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_sessions_work" ON "agent_sessions" USING btree ("work_id");--> statement-breakpoint
ALTER TABLE "agent_sessions" ADD CONSTRAINT "agent_sessions_turn_state" CHECK ("agent_sessions"."turn_state" IN ('idle', 'working', 'waiting'));