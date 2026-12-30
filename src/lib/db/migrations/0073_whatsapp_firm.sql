ALTER TABLE "whatsapp_numbers" ADD COLUMN "firm_id" uuid;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "whatsapp_numbers" ADD CONSTRAINT "whatsapp_numbers_firm_id_lead_firms_id_fk" FOREIGN KEY ("firm_id") REFERENCES "public"."lead_firms"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "whatsapp_numbers_firm_idx" ON "whatsapp_numbers" USING btree ("firm_id");