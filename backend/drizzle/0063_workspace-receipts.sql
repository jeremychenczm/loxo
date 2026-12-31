ALTER TABLE "agent_connections" ADD COLUMN "status_changed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agent_connections" ADD COLUMN "paused_on_computer" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "session_deliveries" ADD COLUMN "files" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "session_deliveries" ADD COLUMN "event" text;--> statement-breakpoint
ALTER TABLE "session_deliveries" ADD COLUMN "settled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "session_deliveries" ADD COLUMN "acked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "session_deliveries" ADD CONSTRAINT "session_deliveries_event" CHECK ("session_deliveries"."event" IN ('session_start', 'prompt', 'tool', 'stop'));--> statement-breakpoint
ALTER TABLE "session_deliveries" ADD CONSTRAINT "session_deliveries_acked" CHECK ("session_deliveries"."acked_at" IS NULL OR "session_deliveries"."settled");--> statement-breakpoint
-- Offers recorded before receipts were kept stay unconfirmed.
UPDATE "session_deliveries" SET "settled" = true;
