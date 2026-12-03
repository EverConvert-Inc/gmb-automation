import { NextResponse } from "next/server";
import { z } from "zod";
import { buildAssistantContext } from "@/lib/ads-assistant-context";
import { assistantPrompt, citedSourceIds, streamAnswer } from "@/lib/ads-assistant-prompt";
import { META_MARK, STREAM_ERROR_MARK, statusLine, type AnswerMeta } from "@/lib/ads-assistant-stream";
import { factCheck } from "@/lib/ads-assistant-factcheck";
import { quickIntent, quickReply } from "@/lib/ads-assistant-intent";
import { yesterdayIsoEastern } from "@/lib/date-utils";
import { stringifyError } from "@/lib/leads/sync";

export const runtime = "nodejs";
export const maxDuration = 180;



const Body = z.object({
  messages: z
    .array(z.object({ role: z.enum(["user", "assistant"]), text: z.string().min(1).max(4000) }))
    .min(1)
    .max(20),
});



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
  const question = parsed.messages[parsed.messages.length - 1].text;
  const encoder = new TextEncoder();
  const headers = { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" };

  // "okay thanks", "hi": answer instantly — no data load, no model call.
  const intent = quickIntent(question);
  if (intent) {
    const previous = parsed.messages.filter((m) => m.role === "assistant").map((m) => m.text);
    return new Response(quickReply(intent, previous), { headers: { ...headers, "x-ads-quick": "1" } });
  }

  // Everything else streams: real status lines while the data loads and the
  // model starts, then the answer as it's written.
  const messages = parsed.messages;
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (t: string) => controller.enqueue(encoder.encode(t));
      try {
        send(statusLine("Reading the accounts…"));
        const ctx = await buildAssistantContext(yesterdayIsoEastern());
        const data = ctx.text;
        const prompt = assistantPrompt(data, messages);
        send(statusLine("Thinking it through…"));
        const result = await streamAnswer(prompt);
        if (!result.ok) {
          send(`${STREAM_ERROR_MARK}Gemini: ${result.error}`);
          return;
        }
        let answer = "";
        for await (const text of result.chunks) {
          answer += text;
          send(text);
        }
        // The dashboard pages it cited, in order — made-up ids are dropped.
        const meta: AnswerMeta = {
          check: factCheck(answer, data),
          sources: citedSourceIds(answer, ctx.sources).map((id) => ctx.sources[id]),
        };
        send(`${META_MARK}${JSON.stringify(meta)}`);
      } catch (err) {
        send(`${STREAM_ERROR_MARK}${stringifyError(err)}`);
      } finally {
        controller.close();
      }
    },
  });
  return new Response(body, { headers });
}
