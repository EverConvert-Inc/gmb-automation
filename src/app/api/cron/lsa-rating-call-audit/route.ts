import { NextResponse } from "next/server";
import { auditRatedCalls, toCsv } from "@/lib/lsa-rating-call-audit";

export const runtime = "nodejs";
export const maxDuration = 300;

function checkCronAuth(req: Request): boolean {
  const expected = process.env.CRON_SECRET;
  if (!expected) return false;
  return req.headers.get("authorization") === `Bearer ${expected}`;
}

// READ-ONLY. For every LSA rating sent to Google, the exact CallRail call the
// rater judged it on (found by its stored transcript excerpt, never by time)
// and that caller's phone number, beside the contact Google's lead lists.
// Never writes, never calls ProvideLeadFeedback.
//
// Not registered in vercel.json: run by hand. Delete once the rater stores
// the matched call itself.
//
// Usage: ?format=csv[&client=<name substring>]
// Rows marked not_checked ran out of time: re-run with &client= for that firm.
export async function GET(req: Request) {
  if (!checkCronAuth(req)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const url = new URL(req.url);
  const { rows, errors } = await auditRatedCalls({
    clientFilter: url.searchParams.get("client"),
    // Leave room under maxDuration to build and send the response.
    deadline: Date.now() + 240_000,
  });

  if (url.searchParams.get("format") === "csv") {
    return new NextResponse(toCsv(rows), {
      headers: {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": 'attachment; filename="lsa-rating-calls.csv"',
      },
    });
  }

  const tally: Record<string, number> = {};
  for (const r of rows) tally[r.callFound] = (tally[r.callFound] ?? 0) + 1;
  const numberMismatch = rows.filter((r) => r.sameNumberAsGoogle === false).length;
  return NextResponse.json({ readOnly: true, rowCount: rows.length, tally, numberMismatch, errors, rows });
}
