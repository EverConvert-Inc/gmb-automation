import { NextResponse } from "next/server";
import { z } from "zod";
import { buildAssistantContext } from "@/lib/ads-assistant-context";
import { generateJson } from "@/lib/gemini";
import { yesterdayIsoEastern } from "@/lib/date-utils";
import { stringifyError } from "@/lib/leads/sync";

export const runtime = "nodejs";
export const maxDuration = 60;

const Body = z.object({
  messages: z
    .array(z.object({ role: z.enum(["user", "assistant"]), text: z.string().min(1).max(4000) }))
    .min(1)
    .max(20),
});

const SYSTEM = [
  "You are the Google Ads analyst for EverConvert, an agency running Google Ads for US personal-injury law firms.",
  "Answer ONLY from the DATA block. Quote the numbers you use. If the data doesn't cover the question, say so plainly and name what's missing — never guess or invent numbers, campaigns or terms.",
  "Calls (CallRail) are the real leads; Google conversions can undercount them — say so when it matters.",
  "You cannot change anything in Google Ads and must never claim to have; recommend, and say what to check.",
  "Be direct and short: lead with the answer, then at most a few bullet lines of evidence. Use plain text; '- ' for bullets; no tables, no headings.",
  'Return JSON only: {"answer":"..."}',
].join(" ");

// The Google Ads assistant (chat on /ads/*): answers questions about the
// accounts from the stored data the dashboard already shows. Read-only —
// it reads the database and calls Gemini; nothing is written anywhere.
// Behind the normal Supabase middleware gate.
export async function POST(req: Request) {
  let parsed;
  try {
    parsed = Body.parse(await req.json());
  } catch {
    return NextResponse.json({ error: "messages: 1–20 turns of { role, text }" }, { status: 400 });
  }
  if (parsed.messages[parsed.messages.length - 1].role !== "user") {
    return NextResponse.json({ error: "the last message must be the question" }, { status: 400 });
  }
  try {
    const data = await buildAssistantContext(yesterdayIsoEastern());
    const transcript = parsed.messages
      .map((m) => `${m.role === "user" ? "USER" : "ASSISTANT"}: ${m.text}`)
      .join("\n\n");
    const result = await generateJson(SYSTEM, `DATA:\n${data}\n\nCONVERSATION:\n${transcript}`, { timeoutMs: 45_000 });
    if (!result.ok) return NextResponse.json({ error: `Gemini: ${result.error}` }, { status: 502 });
    let answer = "";
    try {
      answer = String((JSON.parse(result.text) as { answer?: unknown }).answer ?? "").trim();
    } catch {
      answer = result.text.trim();
    }
    if (!answer) return NextResponse.json({ error: "Empty answer — try rephrasing." }, { status: 502 });
    return NextResponse.json({ answer });
  } catch (err) {
    return NextResponse.json({ error: stringifyError(err) }, { status: 500 });
  }
}
