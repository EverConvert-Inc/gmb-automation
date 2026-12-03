// Pins migration 0067: create ads_assistant_threads (the assistant chat's
// saved conversations, per signed-in user), enable RLS, add the user index —
// nothing else.
// Additive only: no existing table touched, no data changed.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const DIR = join(process.cwd(), "src", "lib", "db", "migrations");
const sql = readFileSync(join(DIR, "0067_ads_assistant_threads.sql"), "utf8");
const statements = sql.split("--> statement-breakpoint").map((s) => s.trim()).filter(Boolean);

describe("migration 0067_ads_assistant_threads", () => {
  it("creates the table, enables RLS and adds the user index", () => {
    expect(statements).toHaveLength(3);
    expect(statements[0]).toMatch(/^CREATE TABLE IF NOT EXISTS "ads_assistant_threads"/);
    expect(statements[1]).toBe('ALTER TABLE "ads_assistant_threads" ENABLE ROW LEVEL SECURITY;');
    expect(statements[2]).toMatch(/^CREATE INDEX IF NOT EXISTS "ads_assistant_threads_user_idx"/);
  });

  it("only creates the one new table and changes no existing data", () => {
    const created = [...sql.matchAll(/CREATE TABLE (?:IF NOT EXISTS )?"([^"]+)"/g)].map((m) => m[1]);
    expect(created).toEqual(["ads_assistant_threads"]);
    // Strip the FK's referential-action clauses first — "ON DELETE cascade" /
    // "ON UPDATE no action" are not data mutations, they're constraint config.
    const withoutFkActions = sql.replace(/ON (?:DELETE|UPDATE) (?:cascade|no action|restrict|set null|set default)/gi, "");
    expect(withoutFkActions).not.toMatch(/\b(DROP|INSERT|UPDATE|DELETE|TRUNCATE|RENAME|GRANT|REVOKE)\b/i);
  });

  it("is the next journal entry after 0065", () => {
    const journal = JSON.parse(readFileSync(join(DIR, "meta", "_journal.json"), "utf8")) as {
      entries: { tag: string }[];
    };
    const tags = journal.entries.map((e) => e.tag);
    expect(tags[tags.indexOf("0067_ads_assistant_threads") - 1]).toBe("0066_ppc_reconciliation_mappings");
  });
});
