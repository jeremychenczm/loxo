CREATE TABLE "repository_invites" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"repository_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"role" text NOT NULL,
	"created_by" uuid NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "repository_invites_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "repository_invites_role" CHECK ("repository_invites"."role" IN ('read', 'write', 'maintain', 'admin'))
);
--> statement-breakpoint
ALTER TABLE "repositories" ADD COLUMN "source" text DEFAULT 'directory' NOT NULL;--> statement-breakpoint
ALTER TABLE "repositories" ADD COLUMN "remote_url" text;--> statement-breakpoint
ALTER TABLE "repositories" ADD COLUMN "remote_token_encrypted" text;--> statement-breakpoint
ALTER TABLE "repository_invites" ADD CONSTRAINT "repository_invites_repository_id_repositories_id_fk" FOREIGN KEY ("repository_id") REFERENCES "public"."repositories"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "repository_invites" ADD CONSTRAINT "repository_invites_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "repository_invites_repository" ON "repository_invites" USING btree ("repository_id");--> statement-breakpoint
ALTER TABLE "repositories" ADD CONSTRAINT "repositories_source" CHECK ("repositories"."source" IN ('directory', 'github'));--> statement-breakpoint
ALTER TABLE "repositories" ADD CONSTRAINT "repositories_github_remote" CHECK ("repositories"."source" <> 'github' OR "repositories"."remote_url" IS NOT NULL);