import { NextResponse } from "next/server";
import { listThreads } from "@/lib/queries-ads-assistant-threads";
import { currentUserId } from "@/lib/ads-assistant-user";
import { stringifyError } from "@/lib/leads/sync";

export const runtime = "nodejs";

// The signed-in user's saved assistant chats, newest first.
export async function GET() {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "not signed in" }, { status: 401 });
  try {
    return NextResponse.json({ threads: await listThreads(userId) });
  } catch (err) {
    return NextResponse.json({ error: stringifyError(err) }, { status: 500 });
  }
}
