import { NextResponse } from "next/server";
import { z } from "zod";
import { deleteThreadFor, getThread, saveThread, ThreadMessages } from "@/lib/queries-ads-assistant-threads";
import { currentUserId } from "@/lib/ads-assistant-user";
import { stringifyError } from "@/lib/leads/sync";

export const runtime = "nodejs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const Body = z.object({ messages: ThreadMessages });

// One saved assistant chat of the signed-in user: read, save, delete.
// Ownership comes from the session; another user's thread reads as missing.
async function guard(params: Promise<{ id: string }>) {
  const { id } = await params;
  if (!UUID.test(id)) return { error: NextResponse.json({ error: "invalid thread id" }, { status: 400 }) } as const;
  const userId = await currentUserId();
  if (!userId) return { error: NextResponse.json({ error: "not signed in" }, { status: 401 }) } as const;
  return { id, userId } as const;
}

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const g = await guard(params);
  if ("error" in g) return g.error;
  try {
    const thread = await getThread(g.userId, g.id);
    return thread ? NextResponse.json(thread) : NextResponse.json({ error: "not found" }, { status: 404 });
  } catch (err) {
    return NextResponse.json({ error: stringifyError(err) }, { status: 500 });
  }
}

export async function PUT(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const g = await guard(params);
  if ("error" in g) return g.error;
  let parsed;
  try {
    parsed = Body.parse(await req.json());
  } catch {
    return NextResponse.json({ error: "messages: 1–80 turns" }, { status: 400 });
  }
  try {
    const ok = await saveThread(g.userId, g.id, parsed.messages);
    return ok ? NextResponse.json({ ok: true }) : NextResponse.json({ error: "not found" }, { status: 404 });
  } catch (err) {
    return NextResponse.json({ error: stringifyError(err) }, { status: 500 });
  }
}

export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const g = await guard(params);
  if ("error" in g) return g.error;
  try {
    return (await deleteThreadFor(g.userId, g.id))
      ? NextResponse.json({ ok: true })
      : NextResponse.json({ error: "not found" }, { status: 404 });
  } catch (err) {
    return NextResponse.json({ error: stringifyError(err) }, { status: 500 });
  }
}
