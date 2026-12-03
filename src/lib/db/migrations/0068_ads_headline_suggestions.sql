CREATE TABLE IF NOT EXISTS "ads_headline_suggestions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"ppc_client_id" uuid NOT NULL,
	"created_by" uuid,
	"campaign_name" text NOT NULL,
	"ad_group_name" text NOT NULL,
	"ad_conversions" numeric(14, 2) DEFAULT '0' NOT NULL,
	"existing_headlines" jsonb NOT NULL,
	"suggestions" jsonb NOT NULL,
	"rejected" jsonb NOT NULL,
	"model" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ads_headline_suggestions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "ads_headline_suggestions" ADD CONSTRAINT "ads_headline_suggestions_ppc_client_id_ppc_clients_id_fk" FOREIGN KEY ("ppc_client_id") REFERENCES "public"."ppc_clients"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ads_headline_suggestions_client_idx" ON "ads_headline_suggestions" USING btree ("ppc_client_id","created_at");