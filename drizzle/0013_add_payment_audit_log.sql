CREATE TABLE "payment_audit_log" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "payment_audit_log_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"public_id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"user_id" bigint,
	"registration_id" bigint,
	"source" text DEFAULT 'razor_payment' NOT NULL,
	"action" text NOT NULL,
	"razorpay_order_id" text,
	"razorpay_payment_id" text,
	"http_status" integer,
	"request_json" jsonb,
	"response_json" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_audit_log_public_id_unique" UNIQUE("public_id")
);
--> statement-breakpoint
ALTER TABLE "payment_audit_log" ADD CONSTRAINT "payment_audit_log_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_audit_log" ADD CONSTRAINT "payment_audit_log_registration_id_workshop_registrations_id_fk" FOREIGN KEY ("registration_id") REFERENCES "public"."workshop_registrations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "payment_audit_log_source_action_idx" ON "payment_audit_log" USING btree ("source","action");--> statement-breakpoint
CREATE INDEX "payment_audit_log_order_idx" ON "payment_audit_log" USING btree ("razorpay_order_id");--> statement-breakpoint
CREATE INDEX "payment_audit_log_reg_idx" ON "payment_audit_log" USING btree ("registration_id");--> statement-breakpoint
CREATE INDEX "payment_audit_log_user_idx" ON "payment_audit_log" USING btree ("user_id");