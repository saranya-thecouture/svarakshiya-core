ALTER TABLE "programs" ADD COLUMN "registration_mode" text DEFAULT 'closed' NOT NULL;--> statement-breakpoint
ALTER TABLE "programs" ADD COLUMN "pass_prefix" text DEFAULT 'SVK' NOT NULL;