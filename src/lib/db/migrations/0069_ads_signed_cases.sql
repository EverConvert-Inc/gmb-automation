CREATE TABLE IF NOT EXISTS "ads_signed_cases" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"ppc_client_id" uuid NOT NULL,
	"person_key" text NOT NULL,
	"kind" text NOT NULL,
	"campaign_ids" text[],
	"campaign_name" text,
	"first_touch_source" text,
	"first_touch_form" boolean,
	"first_touch_at" timestamp with time zone,
	"signed_call_at" timestamp with time zone,
	"cost" numeric(14, 2),
	"cost_from" date,
	"cost_to" date,
	"slack_sent_at" timestamp with time zone,
	"detected_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ads_signed_cases_unique" UNIQUE("ppc_client_id","person_key")
);
--> statement-breakpoint
ALTER TABLE "ads_signed_cases" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "ads_signed_cases" ADD CONSTRAINT "ads_signed_cases_ppc_client_id_ppc_clients_id_fk" FOREIGN KEY ("ppc_client_id") REFERENCES "public"."ppc_clients"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
