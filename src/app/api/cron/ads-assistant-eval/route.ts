import { NextResponse } from "next/server";
import { buildAssistantContext } from "@/lib/ads-assistant-context";
import { assistantPrompt, streamAnswer } from "@/lib/ads-assistant-prompt";
import { buildEvalCases, gradeAnswer } from "@/lib/ads-assistant-eval";
import { factCheck } from "@/lib/ads-assistant-factcheck";
import { stripSourceMarkers } from "@/lib/ads-assistant-stream";
import { yesterdayIsoEastern } from "@/lib/date-utils";
import { stringifyError } from "@/lib/leads/sync";

export const runtime = "nodejs";
export const maxDuration = 300;

function checkCronAuth(req: Request): boolean {
  const expected = process.env.CRON_SECRET;
  if (!expected) return false;
  return req.headers.get("authorization") === `Bearer ${expected}`;
}

// Accuracy check for the Google Ads assistant (the chat on /ads/*). Asks the
// real model questions whose right answers are computed from the same data
// it's given — top spenders, highest cost per call, one account's spend and
// calls, tracking gaps, spend with no calls, biggest increase — and grades
// each reply (right accounts, right order, right figures; see
// ads-assistant-eval.ts), plus the dollar-figure fact-check.
//
// Read-only. CRON_SECRET-gated like the crons, deliberately NOT scheduled in
// vercel.json — run it by hand after changing the prompt, the model or the
// data snapshot:
//   curl -H "Authorization: Bearer $CRON_SECRET" https://<app>/api/cron/ads-assistant-eval
export async function GET(req: Request) {
  if (!checkCronAuth(req)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  try {
    const ctx = await buildAssistantContext(yesterdayIsoEastern());
    const cases = buildEvalCases(ctx.portfolio);
    const allNames = ctx.portfolio.map((r) => r.name);

    const results = await Promise.all(
      cases.map(async (c) => {
        const stream = await streamAnswer(assistantPrompt(ctx.text, [{ role: "user", text: c.question }]));
        if (!stream.ok) {
          return { id: c.id, question: c.question, expected: c.expectedSummary, pass: false, problems: [`model error: ${stream.error}`], model: stream.model, answer: "" };
        }
        let answer = "";
        for await (const t of stream.chunks) answer += t;
        // Source markers ("[T3]") aren't part of the answer being graded.
        const grade = gradeAnswer(c, stripSourceMarkers(answer), allNames);
        const figures = factCheck(answer, ctx.text);
        return {
          id: c.id,
          question: c.question,
          expected: c.expectedSummary,
          pass: grade.pass,
          problems: grade.problems,
          figures: { checked: figures.checked, notInData: figures.unmatched },
          model: stream.model,
          answer,
        };
      }),
    );
    const passed = results.filter((r) => r.pass).length;
    return NextResponse.json({
      through: ctx.through,
      score: `${passed}/${results.length}`,
      passed,
      total: results.length,
      results,
    });
  } catch (err) {
    return NextResponse.json({ error: stringifyError(err) }, { status: 500 });
  }
}
