import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "./db/client";
import { adsAssistantThreads } from "./db/schema";
import { titleFrom, type SavedMsg } from "./ads-assistant-history";

// Saved assistant conversations, always scoped to the signed-in user: every
// query takes the user id from the session (never from the request body), so
// one person can't read, overwrite or delete another's chats.

export const MAX_THREADS_PER_USER = 50;

export const ThreadMessages = z
  .array(
    z.union([
      z.object({ role: z.literal("user"), text: z.string().max(4000) }),
      z.object({
        role: z.literal("assistant"),
        text: z.string().max(20000),
        status: z.enum(["streaming", "complete", "error"]),
        error: z.string().max(1000).optional(),
        check: z
          .object({ checked: z.number(), matched: z.number(), unmatched: z.array(z.string()).max(50) })
          .optional(),
        sources: z
          .array(z.object({ id: z.string().max(10), kind: z.string().max(20), title: z.string().max(200), url: z.string().max(500) }))
          .max(40)
          .optional(),
      }),
    ]),
  )
  .min(1)
  .max(80);

export type ThreadSummary = { id: string; title: string; updatedAt: string; questions: number };

export async function listThreads(userId: string): Promise<ThreadSummary[]> {
  const rows = await db
    .select({
      id: adsAssistantThreads.id,
      title: adsAssistantThreads.title,
      updatedAt: adsAssistantThreads.updatedAt,
      questions: sql<number>`(select count(*)::int from jsonb_array_elements(${adsAssistantThreads.messages}) m where m->>'role' = 'user')`,
    })
    .from(adsAssistantThreads)
    .where(eq(adsAssistantThreads.userId, userId))
    .orderBy(desc(adsAssistantThreads.updatedAt))
    .limit(MAX_THREADS_PER_USER);
  return rows.map((r) => ({ ...r, updatedAt: r.updatedAt.toISOString(), questions: Number(r.questions) }));
}

export async function getThread(userId: string, id: string): Promise<{ id: string; messages: SavedMsg[] } | null> {
  const [row] = await db
    .select({ id: adsAssistantThreads.id, messages: adsAssistantThreads.messages })
    .from(adsAssistantThreads)
    .where(and(eq(adsAssistantThreads.id, id), eq(adsAssistantThreads.userId, userId)));
  return row ? { id: row.id, messages: row.messages as SavedMsg[] } : null;
}

// Creates or updates a thread. A thread id that belongs to someone else is
// left untouched and reported as not saved.
export async function saveThread(userId: string, id: string, messages: SavedMsg[]): Promise<boolean> {
  const firstQuestion = messages.find((m) => m.role === "user")?.text ?? "Untitled";
  const now = new Date();
  const saved = await db
    .insert(adsAssistantThreads)
    .values({ id, userId, title: titleFrom(firstQuestion), messages, createdAt: now, updatedAt: now })
    .onConflictDoUpdate({
      target: adsAssistantThreads.id,
      set: { messages, updatedAt: now },
      where: eq(adsAssistantThreads.userId, userId),
    })
    .returning({ id: adsAssistantThreads.id });
  if (saved.length === 0) return false;

  // Keep each person's most recent MAX_THREADS_PER_USER.
  const keep = await db
    .select({ id: adsAssistantThreads.id })
    .from(adsAssistantThreads)
    .where(eq(adsAssistantThreads.userId, userId))
    .orderBy(desc(adsAssistantThreads.updatedAt))
    .offset(MAX_THREADS_PER_USER);
  if (keep.length > 0) {
    await db.delete(adsAssistantThreads).where(
      and(
        eq(adsAssistantThreads.userId, userId),
        inArray(
          adsAssistantThreads.id,
          keep.map((k) => k.id),
        ),
      ),
    );
  }
  return true;
}

export async function deleteThreadFor(userId: string, id: string): Promise<boolean> {
  const gone = await db
    .delete(adsAssistantThreads)
    .where(and(eq(adsAssistantThreads.id, id), eq(adsAssistantThreads.userId, userId)))
    .returning({ id: adsAssistantThreads.id });
  return gone.length > 0;
}
