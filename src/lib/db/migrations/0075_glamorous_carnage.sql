CREATE TABLE IF NOT EXISTS "lsa_lead_replies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"lsa_client_id" uuid NOT NULL,
	"lead_id" text NOT NULL,
	"lead_created_at" timestamp with time zone,
	"lead_type" text,
	"lead_charged" boolean,
	"service_id" text,
	"category_id" text,
	"action" text,
	"reason" text,
	"classification" text,
	"requested_service" text,
	"service_was_enabled" boolean,
	"model_reasoning" text,
	"proposed_reply" text,
	"evidence_excerpt" text,
	"not_judged_reason" text,
	"model" text,
	"status" text DEFAULT 'proposed' NOT NULL,
	"sent_reply" text,
	"sent_at" timestamp with time zone,
	"send_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "lsa_lead_replies_unique" UNIQUE("lsa_client_id","lead_id")
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "lsa_lead_replies" ADD CONSTRAINT "lsa_lead_replies_lsa_client_id_lsa_clients_id_fk" FOREIGN KEY ("lsa_client_id") REFERENCES "public"."lsa_clients"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "lsa_lead_replies_client_idx" ON "lsa_lead_replies" USING btree ("lsa_client_id");