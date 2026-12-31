import { desc, eq } from "drizzle-orm";
import { db } from "./db/client";
import { lsaClients, lsaLeadReplies, type LsaLeadReply } from "./db/schema";

export type LsaReplyGroup = {
  clientId: string;
  clientName: string;
  slug: string;
  counts: { take: number; decline: number; skip: number; other: number; total: number };
  rows: LsaLeadReply[];
};

// Stored reply decisions, grouped by account, newest lead first within each,
// most-active accounts first. Read-only; populated by the reply dry run.
export async function getLsaReplyGroups(): Promise<LsaReplyGroup[]> {
  const rows = await db
    .select({ reply: lsaLeadReplies, clientName: lsaClients.name, slug: lsaClients.slug })
    .from(lsaLeadReplies)
    .innerJoin(lsaClients, eq(lsaClients.id, lsaLeadReplies.lsaClientId))
    .orderBy(desc(lsaLeadReplies.leadCreatedAt));

  const byClient = new Map<string, LsaReplyGroup>();
  for (const r of rows) {
    const g =
      byClient.get(r.reply.lsaClientId) ??
      ({
        clientId: r.reply.lsaClientId,
        clientName: r.clientName,
        slug: r.slug,
        counts: { take: 0, decline: 0, skip: 0, other: 0, total: 0 },
        rows: [],
      } satisfies LsaReplyGroup);
    g.rows.push(r.reply);
    g.counts.total += 1;
    if (r.reply.action === "take") g.counts.take += 1;
    else if (r.reply.action === "decline") g.counts.decline += 1;
    else if (r.reply.action === "skip") g.counts.skip += 1;
    else g.counts.other += 1;
    byClient.set(r.reply.lsaClientId, g);
  }
  return [...byClient.values()].sort((a, b) => b.counts.total - a.counts.total);
}
