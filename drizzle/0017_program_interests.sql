CREATE TABLE "program_interests" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "program_interests_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"public_id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"program" text NOT NULL,
	"program_title" text NOT NULL,
	"full_name" text NOT NULL,
	"email" text NOT NULL,
	"whatsapp" text NOT NULL,
	"skill_level" text,
	"user_id" bigint,
	"source" text,
	"contacted_at" timestamp with time zone,
	"notes" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "program_interests_public_id_unique" UNIQUE("public_id")
);
--> statement-breakpoint
ALTER TABLE "program_interests" ADD CONSTRAINT "program_interests_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "program_interests_program_idx" ON "program_interests" USING btree ("program");--> statement-breakpoint
CREATE INDEX "program_interests_email_idx" ON "program_interests" USING btree ("email");--> statement-breakpoint
CREATE INDEX "program_interests_user_idx" ON "program_interests" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "program_interests_program_email_active_idx" ON "program_interests" USING btree ("program","email") WHERE "program_interests"."deleted_at" IS NULL;