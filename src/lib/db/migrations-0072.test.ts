// Pins migration 0072 to what was approved: five new tables with RLS on,
// two new columns on ppc_search_terms_daily, nothing else touched, and
// every statement safe to re-run — it may be applied by hand in Supabase
// first, then again by the build's `drizzle-kit migrate`.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const DIR = join(process.cwd(), "src", "lib", "db", "migrations");
const sql = readFileSync(join(DIR, "0072_search_terms_review.sql"), "utf8");
const statements = sql.split("--> statement-breakpoint").map((s) => s.trim()).filter(Boolean);
const NEW_TABLES = [
  "ppc_negative_keyword_sends",
  "ppc_negative_keywords",
  "ppc_negative_lists",
  "ppc_pmax_search_terms_daily",
  "ppc_search_term_conversions_daily",
];

describe("migration 0072_search_terms_review", () => {
  it("creates only the five new tables, with RLS enabled and no policies", () => {
    const created = [...sql.matchAll(/CREATE TABLE IF NOT EXISTS "([^"]+)"/g)].map((m) => m[1]);
    expect(created.sort()).toEqual(NEW_TABLES);
    for (const t of NEW_TABLES) expect(sql).toContain(`ALTER TABLE "${t}" ENABLE ROW LEVEL SECURITY`);
    expect(sql).not.toMatch(/FORCE ROW LEVEL SECURITY|CREATE POLICY/i);
  });

  it("changes one existing table, by adding two columns with defaults", () => {
    const altered = new Set([...sql.matchAll(/ALTER TABLE "([^"]+)"/g)].map((m) => m[1]));
    expect([...altered].sort()).toEqual([...NEW_TABLES, "ppc_search_terms_daily"].sort());
    const added = statements.filter((s) => s.includes("ADD COLUMN"));
    expect(added).toEqual([
      `ALTER TABLE "ppc_search_terms_daily" ADD COLUMN IF NOT EXISTS "status" text DEFAULT '' NOT NULL;`,
      `ALTER TABLE "ppc_search_terms_daily" ADD COLUMN IF NOT EXISTS "blocked_by" text DEFAULT '' NOT NULL;`,
    ]);
    expect(sql).not.toMatch(/\b(DROP|INSERT|UPDATE|DELETE|TRUNCATE|RENAME|GRANT|REVOKE)\b(?! no action)(?! cascade)/);
  });

  it("is idempotent statement by statement", () => {
    for (const s of statements) {
      const ok =
        /^CREATE TABLE IF NOT EXISTS /.test(s) ||
        /^CREATE INDEX IF NOT EXISTS /.test(s) ||
        /^ALTER TABLE "[^"]+" ENABLE ROW LEVEL SECURITY;$/.test(s) ||
        /^ALTER TABLE "ppc_search_terms_daily" ADD COLUMN IF NOT EXISTS /.test(s) ||
        (/^DO \$\$ BEGIN/.test(s) && /WHEN duplicate_object THEN null/.test(s));
      expect(ok, s.slice(0, 80)).toBe(true);
    }
  });

  it("only references ppc_clients", () => {
    const refs = [...sql.matchAll(/REFERENCES "public"\."([^"]+)"/g)].map((m) => m[1]);
    expect(new Set(refs)).toEqual(new Set(["ppc_clients"]));
  });
});
