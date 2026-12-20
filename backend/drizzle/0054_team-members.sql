CREATE TABLE "repository_members" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"repository_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"role" text NOT NULL,
	"added_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "repository_members_role" CHECK ("repository_members"."role" IN ('read', 'write', 'maintain', 'admin', 'owner'))
);
--> statement-breakpoint
ALTER TABLE "human_requests" ADD COLUMN "answered_by" uuid;--> statement-breakpoint
ALTER TABLE "repositories" ADD COLUMN "merge_min_role" text DEFAULT 'maintain' NOT NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "created_by" uuid;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "last_seen_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "repository_members" ADD CONSTRAINT "repository_members_repository_id_repositories_id_fk" FOREIGN KEY ("repository_id") REFERENCES "public"."repositories"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "repository_members" ADD CONSTRAINT "repository_members_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "repository_members" ADD CONSTRAINT "repository_members_added_by_users_id_fk" FOREIGN KEY ("added_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "repository_members_repository_user" ON "repository_members" USING btree ("repository_id","user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "repository_members_one_owner" ON "repository_members" USING btree ("repository_id") WHERE "repository_members"."role" = 'owner';--> statement-breakpoint
CREATE INDEX "repository_members_user" ON "repository_members" USING btree ("user_id");--> statement-breakpoint
ALTER TABLE "human_requests" ADD CONSTRAINT "human_requests_answered_by_users_id_fk" FOREIGN KEY ("answered_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "repositories" ADD CONSTRAINT "repositories_merge_min_role" CHECK ("repositories"."merge_min_role" IN ('write', 'maintain', 'admin'));--> statement-breakpoint
INSERT INTO "repository_members" ("repository_id", "user_id", "role") SELECT "id", "user_id", 'owner' FROM "repositories";--> statement-breakpoint
UPDATE "tasks" SET "created_by" = "user_id";--> statement-breakpoint
UPDATE "human_requests" SET "answered_by" = "tasks"."user_id" FROM "tasks" WHERE "tasks"."id" = "human_requests"."task_id" AND "human_requests"."status" = 'answered';
