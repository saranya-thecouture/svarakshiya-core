CREATE TABLE "workshop_registrations" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "workshop_registrations_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"public_id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"program" text NOT NULL,
	"program_title" text NOT NULL,
	"full_name" text NOT NULL,
	"email" text NOT NULL,
	"whatsapp" text NOT NULL,
	"skill_level" text NOT NULL,
	"amount_inr" integer NOT NULL,
	"razorpay_order_id" text,
	"razorpay_payment_id" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"pass_id" text,
	"failure_reason" text,
	"paid_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "workshop_registrations_public_id_unique" UNIQUE("public_id")
);
--> statement-breakpoint
CREATE INDEX "workshop_registrations_email_idx" ON "workshop_registrations" USING btree ("email");--> statement-breakpoint
CREATE INDEX "workshop_registrations_order_idx" ON "workshop_registrations" USING btree ("razorpay_order_id");--> statement-breakpoint
CREATE INDEX "workshop_registrations_status_idx" ON "workshop_registrations" USING btree ("status");