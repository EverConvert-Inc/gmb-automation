import { NextResponse } from "next/server";
import { z } from "zod";
import { buildAssistantContext } from "@/lib/ads-assistant-context";
import { streamText } from "@/lib/gemini";
import { STREAM_ERROR_MARK } from "@/lib/ads-assistant-stream";
import { yesterdayIsoEastern } from "@/lib/date-utils";
import { stringifyError } from "@/lib/leads/sync";

export const runtime = "nodejs";
export const maxDuration = 180;

// The chat's model. gemini-4-hydrogen (Gemini 4, high reasoning by default;
// $1.50 / $7.50 per 1M tokens — the same as gemini-3.8-flash from Jan 2027)
// per Google's model list, 2026-12-03. Gemini 4 models had no "stable" badge
// then, so a failure falls back to the stable gemini-3.8-flash rather than
// failing the question. ADS_ASSISTANT_GEMINI_MODEL overrides the first choice.
const PRIMARY_MODEL = "gemini-4-hydrogen";
const FALLBACK_MODEL = "gemini-3.8-flash";

const Body = z.object({
  messages: z
    .array(z.object({ role: z.enum(["user", "assistant"]), text: z.string().min(1).max(4000) }))
    .min(1)
    .max(20),
});

const SYSTEM = [
  "You are the senior Google Ads analyst for EverConvert, an agency running Google Ads for US personal-injury law firms. You're answering a colleague who knows Google Ads.",
  "Answer ONLY from the DATA block, but use all of it: the PORTFOLIO table already has this week vs last week per account, and every account lists campaigns and search terms for this week, last week and 30 days. Never say the data lacks something it contains.",
  "Lead with the direct answer in one or two sentences — names and dollar figures — then up to 5 bullet lines of evidence. No preamble, no restating the question, no generic advice ('check your logs', 'review regularly').",
  "'Wasted' means spend that produced nothing: search terms or campaigns with spend and 0 Google conversions, weighed against the account's calls. Calls are the real leads and Google conversions can undercount them — if an account has calls but few Google conversions, say that its spend may not be wasted, just untracked, in ONE short clause.",
  "Rank and compare across accounts when asked. Quote exact numbers from the data. If something truly isn't in the data, say exactly what is missing in one sentence.",
  "You cannot change anything in Google Ads and never claim to; recommend concrete actions (add as negative, raise or cut budget by $X, fix the call import).",
  "Plain text; '- ' for bullets; no tables, no headings, no markdown bold.",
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
    const prompt = `DATA:\n${data}\n\nCONVERSATION:\n${transcript}`;
    const primary = process.env.ADS_ASSISTANT_GEMINI_MODEL?.trim() || PRIMARY_MODEL;
    let model = primary;
    let result = await streamText(SYSTEM, prompt, { model, timeoutMs: 100_000 });
    if (!result.ok && primary !== FALLBACK_MODEL) {
      console.warn(`[ads/ask] ${primary} failed, falling back to ${FALLBACK_MODEL}: ${result.error}`);
      model = FALLBACK_MODEL;
      result = await streamText(SYSTEM, prompt, { model, timeoutMs: 60_000 });
    }
    if (!result.ok) return NextResponse.json({ error: `Gemini: ${result.error}` }, { status: 502 });

    // Stream the answer's text straight through as it's written.
    const chunks = result.chunks;
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          for await (const text of chunks) controller.enqueue(encoder.encode(text));
        } catch (err) {
          controller.enqueue(encoder.encode(`${STREAM_ERROR_MARK}${stringifyError(err)}`));
        } finally {
          controller.close();
        }
      },
    });
    return new Response(body, {
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-store",
        "x-ads-model": model,
      },
    });
  } catch (err) {
    return NextResponse.json({ error: stringifyError(err) }, { status: 500 });
  }
}
