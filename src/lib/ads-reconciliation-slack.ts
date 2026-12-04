import type { CompareStatus } from "./ads-reconciliation-auto";
import type { ReconReportRow } from "./queries-google-ads-reconciliation";

// The weekly tracking check (/ads/reconciliation) as a Slack message
// (incoming-webhook Block Kit). Pure. Only problems get lines, grouped by
// finding with signed cases first; in-line accounts are counted, accounts we
// can't judge are named once. Slack caps a text block at 3,000 characters.

const MAX_TEXT = 2900;

// What gets posted, in this order — the same names the page uses.
export const ALERT_GROUPS: Array<{ status: CompareStatus; title: string }> = [
  { status: "not_imported", title: "Signed not in Google" },
  { status: "missing", title: "Real calls not in Google" },
  { status: "taps", title: "Bidding on taps" },
  { status: "over", title: "Counting too many" },
];

function day(iso: string): string {
  return new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", month: "short", day: "numeric" });
}

const clip = (t: string) => (t.length > MAX_TEXT ? `${t.slice(0, MAX_TEXT)}…` : t);

export function reconToSlack(
  report: ReconReportRow[],
  from: string,
  to: string,
  appUrl: string,
): { text: string; blocks: unknown[]; flagged: number } {
  const ok = report.filter((r) => r.ok);
  const failed = report.filter((r) => !r.ok);
  const flaggedIds = new Set<string>();
  const groups = ALERT_GROUPS.map((g) => {
    const lines = ok.flatMap((r) =>
      r.rows.filter((c) => c.status === g.status).map((c) => {
        flaggedIds.add(r.id);
        return `• *${r.name}* — ${c.text}`;
      }),
    );
    return { ...g, lines };
  }).filter((g) => g.lines.length > 0);
  const noTags = ok.filter((r) => !flaggedIds.has(r.id) && r.rows.some((c) => c.status === "no_tags")).map((r) => r.name);
  const inLine = ok.length - flaggedIds.size - noTags.length;
  const flagged = flaggedIds.size;
  const link = `${appUrl.replace(/\/$/, "")}/ads/reconciliation`;

  const summary =
    flagged === 0
      ? `Every account's tracking is in line with CallRail (${inLine} checked).`
      : `${flagged} account${flagged === 1 ? " has" : "s have"} tracking to fix · ${inLine} in line.`;

  const blocks: unknown[] = [
    { type: "header", text: { type: "plain_text", text: `Google Ads tracking check — ${day(from)} to ${day(to)}` } },
    { type: "section", text: { type: "mrkdwn", text: summary } },
  ];
  for (const g of groups) {
    blocks.push({ type: "divider" });
    blocks.push({ type: "section", text: { type: "mrkdwn", text: clip(`:large_orange_circle: *${g.title}*\n${g.lines.join("\n")}`) } });
  }
  const notes: string[] = [];
  if (noTags.length) notes.push(`Can't judge calls (no junk tags set up): ${noTags.join(", ")}.`);
  if (failed.length) notes.push(`Couldn't read Google Ads for: ${failed.map((r) => r.name).join(", ")}.`);
  if (notes.length) blocks.push({ type: "section", text: { type: "mrkdwn", text: clip(notes.join("\n")) } });
  blocks.push({
    type: "context",
    elements: [
      {
        type: "mrkdwn",
        text: `Google Ads conversions vs CallRail (real calls = first-time PPC calls minus junk tags) · <${link}|Open reconciliation> · read-only, nothing was changed in Google Ads`,
      },
    ],
  });
  return { text: `Google Ads tracking check — ${summary}`, blocks, flagged };
}
