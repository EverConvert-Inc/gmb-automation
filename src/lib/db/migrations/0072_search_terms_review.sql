CREATE TABLE IF NOT EXISTS "ppc_negative_keyword_sends" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"ppc_client_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" text DEFAULT '' NOT NULL,
	"requested" jsonb NOT NULL,
	"result" jsonb NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ppc_negative_keyword_sends" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ppc_negative_keywords" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"ppc_client_id" uuid NOT NULL,
	"level" text NOT NULL,
	"google_ads_campaign_id" text DEFAULT '' NOT NULL,
	"ad_group_id" text DEFAULT '' NOT NULL,
	"shared_set_id" text DEFAULT '' NOT NULL,
	"keyword_text" text NOT NULL,
	"match_type" text NOT NULL,
	"ingested_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ppc_negative_keywords" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ppc_negative_lists" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"ppc_client_id" uuid NOT NULL,
	"shared_set_id" text NOT NULL,
	"name" text NOT NULL,
	"campaign_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"account_level" boolean DEFAULT false NOT NULL,
	"ingested_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ppc_negative_lists_unique" UNIQUE("ppc_client_id","shared_set_id")
);
--> statement-breakpoint
ALTER TABLE "ppc_negative_lists" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ppc_pmax_search_terms_daily" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"ppc_client_id" uuid NOT NULL,
	"date" date NOT NULL,
	"google_ads_campaign_id" text NOT NULL,
	"campaign_name" text NOT NULL,
	"search_term" text NOT NULL,
	"search_term_hash" text NOT NULL,
	"blocked_by" text DEFAULT '' NOT NULL,
	"clicks" integer DEFAULT 0 NOT NULL,
	"impressions" integer DEFAULT 0 NOT NULL,
	"cost_micros" bigint DEFAULT 0 NOT NULL,
	"conversions" numeric(14, 2) DEFAULT '0' NOT NULL,
	"ingested_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ppc_pmax_search_terms_daily_unique" UNIQUE("ppc_client_id","date","google_ads_campaign_id","search_term_hash")
);
--> statement-breakpoint
ALTER TABLE "ppc_pmax_search_terms_daily" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ppc_search_term_conversions_daily" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"ppc_client_id" uuid NOT NULL,
	"date" date NOT NULL,
	"google_ads_campaign_id" text NOT NULL,
	"ad_group_id" text NOT NULL,
	"search_term" text NOT NULL,
	"search_term_hash" text NOT NULL,
	"conversion_action_id" text NOT NULL,
	"action_name" text DEFAULT '' NOT NULL,
	"action_type" text DEFAULT '' NOT NULL,
	"action_category" text DEFAULT '' NOT NULL,
	"action_origin" text DEFAULT '' NOT NULL,
	"bucket" text DEFAULT 'other' NOT NULL,
	"conversions" numeric(14, 2) DEFAULT '0' NOT NULL,
	"all_conversions" numeric(14, 2) DEFAULT '0' NOT NULL,
	"ingested_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ppc_search_term_conversions_daily_unique" UNIQUE("ppc_client_id","date","google_ads_campaign_id","ad_group_id","search_term_hash","conversion_action_id")
);
--> statement-breakpoint
ALTER TABLE "ppc_search_term_conversions_daily" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "ppc_search_terms_daily" ADD COLUMN IF NOT EXISTS "status" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "ppc_search_terms_daily" ADD COLUMN IF NOT EXISTS "blocked_by" text DEFAULT '' NOT NULL;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "ppc_negative_keyword_sends" ADD CONSTRAINT "ppc_negative_keyword_sends_ppc_client_id_ppc_clients_id_fk" FOREIGN KEY ("ppc_client_id") REFERENCES "public"."ppc_clients"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "ppc_negative_keywords" ADD CONSTRAINT "ppc_negative_keywords_ppc_client_id_ppc_clients_id_fk" FOREIGN KEY ("ppc_client_id") REFERENCES "public"."ppc_clients"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "ppc_negative_lists" ADD CONSTRAINT "ppc_negative_lists_ppc_client_id_ppc_clients_id_fk" FOREIGN KEY ("ppc_client_id") REFERENCES "public"."ppc_clients"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "ppc_pmax_search_terms_daily" ADD CONSTRAINT "ppc_pmax_search_terms_daily_ppc_client_id_ppc_clients_id_fk" FOREIGN KEY ("ppc_client_id") REFERENCES "public"."ppc_clients"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "ppc_search_term_conversions_daily" ADD CONSTRAINT "ppc_search_term_conversions_daily_ppc_client_id_ppc_clients_id_fk" FOREIGN KEY ("ppc_client_id") REFERENCES "public"."ppc_clients"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ppc_negative_keyword_sends_client_idx" ON "ppc_negative_keyword_sends" USING btree ("ppc_client_id","created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ppc_negative_keywords_client_idx" ON "ppc_negative_keywords" USING btree ("ppc_client_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ppc_pmax_search_terms_daily_client_date_idx" ON "ppc_pmax_search_terms_daily" USING btree ("ppc_client_id","date");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ppc_search_term_conversions_daily_client_date_idx" ON "ppc_search_term_conversions_daily" USING btree ("ppc_client_id","date");