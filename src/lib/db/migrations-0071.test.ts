// Pins migration 0071: add locations.review_stale_alerted_at (review-velocity
// flag state). Additive only — one ADD COLUMN on an existing table, no data
// changed, no table created or dropped.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const DIR = join(process.cwd(), "src", "lib", "db", "migrations");
const sql = readFileSync(join(DIR, "0071_review_stale_alert.sql"), "utf8");
const statements = sql.split("--> statement-breakpoint").map((s) => s.trim()).filter(Boolean);

describe("migration 0071_review_stale_alert", () => {
  it("adds the one nullable column to locations", () => {
    expect(statements).toHaveLength(1);
    expect(statements[0]).toMatch(
      /^ALTER TABLE "locations" ADD COLUMN "review_stale_alerted_at" timestamp with time zone;?$/,
    );
  });

  it("creates no table and mutates no data", () => {
    expect(sql).not.toMatch(/CREATE TABLE/i);
    expect(sql).not.toMatch(/\b(DROP|INSERT|UPDATE|DELETE|TRUNCATE|RENAME|GRANT|REVOKE)\b/i);
    expect(sql).not.toMatch(/NOT NULL/i); // nullable: no backfill needed on existing rows
  });

  it("is the next journal entry after 0070", () => {
    const journal = JSON.parse(readFileSync(join(DIR, "meta", "_journal.json"), "utf8")) as {
      entries: { tag: string }[];
    };
    const tags = journal.entries.map((e) => e.tag);
    expect(tags[tags.indexOf("0071_review_stale_alert") - 1]).toBe("0070_ppc_google_ads_login_customer");
  });
});
