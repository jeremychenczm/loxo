CREATE TABLE "project_decisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"number" integer NOT NULL,
	"text" text NOT NULL,
	"reason" text,
	"scope" text NOT NULL,
	"paths" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"replaces" integer,
	"replaced_by" integer,
	"proposed_by" uuid,
	"proposed_by_connection" uuid,
	"proposed_in_work" uuid,
	"commit" text,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"withdraw_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_decisions_status" CHECK ("project_decisions"."status" IN ('draft', 'confirmed', 'superseded', 'withdrawn')),
	CONSTRAINT "project_decisions_scope" CHECK (("project_decisions"."scope" = 'team' AND jsonb_array_length("project_decisions"."paths") = 0) OR ("project_decisions"."scope" = 'paths' AND jsonb_array_length("project_decisions"."paths") BETWEEN 1 AND 10)),
	CONSTRAINT "project_decisions_number_positive" CHECK ("project_decisions"."number" >= 1)
);
--> statement-breakpoint
ALTER TABLE "project_decisions" ADD CONSTRAINT "project_decisions_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_decisions" ADD CONSTRAINT "project_decisions_proposed_by_users_id_fk" FOREIGN KEY ("proposed_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_decisions" ADD CONSTRAINT "project_decisions_proposed_by_connection_agent_connections_id_fk" FOREIGN KEY ("proposed_by_connection") REFERENCES "public"."agent_connections"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_decisions" ADD CONSTRAINT "project_decisions_proposed_in_work_project_works_id_fk" FOREIGN KEY ("proposed_in_work") REFERENCES "public"."project_works"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_decisions" ADD CONSTRAINT "project_decisions_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "project_decisions_number" ON "project_decisions" USING btree ("project_id","number");--> statement-breakpoint
CREATE INDEX "project_decisions_by_status" ON "project_decisions" USING btree ("project_id","status");