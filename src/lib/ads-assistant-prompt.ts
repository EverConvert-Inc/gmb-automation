import { streamText, type GeminiStream } from "./gemini";
import { SOURCE_MARKER } from "./ads-assistant-stream";

// The Google Ads assistant's instructions, model choice and model call —
// shared by the chat route (/api/ads/ask) and its evaluation
// (/api/cron/ads-assistant-eval), so the evaluation grades exactly what the
// chat does.

// The chat's model. gemini-4-hydrogen (Gemini 4, high reasoning by default;
// $1.50 / $7.50 per 1M tokens — the same as gemini-3.8-flash from Jan 2027)
// per Google's model list, 2026-12-03. Gemini 4 models had no "stable" badge
// then, so a failure falls back to the stable gemini-3.8-flash rather than
// failing the question. ADS_ASSISTANT_GEMINI_MODEL overrides the first choice.
export const PRIMARY_MODEL = "gemini-4-hydrogen";
export const FALLBACK_MODEL = "gemini-3.8-flash";

export const ASSISTANT_SYSTEM = [
  "You are the senior Google Ads analyst for EverConvert, an agency running Google Ads for US personal-injury law firms. You're answering a colleague who knows Google Ads.",
  "Answer ONLY from the DATA block, but use all of it: the PORTFOLIO table already has this week vs last week per account, and every account lists campaigns and search terms for this week, last week and 30 days. Never say the data lacks something it contains.",
  "Lead with the direct answer in one or two sentences — names and dollar figures — then up to 5 bullet lines of evidence. No preamble, no restating the question, no generic advice ('check your logs', 'review regularly').",
  "'Wasted' means spend that produced nothing: search terms with spend, no lead and no negative keyword blocking them yet (a phone tap is not a lead; a term marked 'already blocked' has been dealt with, so never suggest adding it as a negative), or campaigns with spend and 0 Google conversions, weighed against the account's opportunities. Opportunities (first-time calls intake tagged Opportunity) are the real leads; raw first-time calls are mostly hang-ups, wrong numbers and out-of-practice callers, so never call them leads or present cost per call as cost per lead. Google conversions can undercount opportunities — if an account has opportunities but few Google conversions, say its spend may not be wasted, just untracked, in ONE short clause.",
  "Rank and compare across accounts when asked. Quote exact numbers from the data — every dollar figure you write is automatically checked against it. Avoid adding figures up; if you must give a total, say 'about'. If something truly isn't in the data, say exactly what is missing in one sentence.",
  "You cannot change anything in Google Ads and never claim to; recommend concrete actions (add as negative, raise or cut budget by $X, fix the call import).",
  "Cite your sources: after each claim or bullet, add the id of the DATA section it came from in square brackets — e.g. [T3] for an account's search terms, [A3] for its spend and campaigns, [C3] for its calls, [P] for the portfolio table. Use the most specific id, at most two per sentence, and only ids that appear in the DATA.",
  "Plain text; '- ' for bullets; no tables, no headings, no markdown bold.",
].join(" ");

// Ids cited in an answer, in order of first appearance, keeping only ids
// that exist (a made-up id is dropped, not linked).
export function citedSourceIds(answer: string, known: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const m of answer.matchAll(SOURCE_MARKER)) {
    if (known[m[1]] && !out.includes(m[1])) out.push(m[1]);
  }
  return out;
}

export function assistantPrompt(data: string, messages: Array<{ role: "user" | "assistant"; text: string }>): string {
  const transcript = messages.map((m) => `${m.role === "user" ? "USER" : "ASSISTANT"}: ${m.text}`).join("\n\n");
  return `DATA:\n${data}\n\nCONVERSATION:\n${transcript}`;
}

// Streams an answer: the configured model first, the stable one if that
// fails before any text arrives.
export async function streamAnswer(prompt: string): Promise<GeminiStream & { model?: string }> {
  const primary = process.env.ADS_ASSISTANT_GEMINI_MODEL?.trim() || PRIMARY_MODEL;
  const first = await streamText(ASSISTANT_SYSTEM, prompt, { model: primary, timeoutMs: 100_000 });
  if (first.ok || primary === FALLBACK_MODEL) return { ...first, model: primary };
  console.warn(`[ads assistant] ${primary} failed, falling back to ${FALLBACK_MODEL}: ${first.error}`);
  const second = await streamText(ASSISTANT_SYSTEM, prompt, { model: FALLBACK_MODEL, timeoutMs: 60_000 });
  return { ...second, model: FALLBACK_MODEL };
}
