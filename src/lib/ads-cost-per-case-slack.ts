import type { CostPerCaseRow } from "./queries-ads-cost-per-case";
import { CPC_RULES } from "./ads-cost-per-case";

// The weekly cost-per-case alert as a Slack message. Pure. Its own message,
// separate from the morning brief: grouped by finding, one line per campaign
// (account — campaign — numbers), biggest spend first. Accounts in line are
// counted, not listed.

const MAX_LINES = 15;
const MAX_TEXT = 2900;
const usd = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;
const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const clip = (t: string) => (t.length > MAX_TEXT ? `${t.slice(0, MAX_TEXT)}…` : t);

function shortDay(iso: string): string {
  return new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", month: "short", day: "numeric" });
}

const GROUPS = [
  { kind: "account_no_case", title: "No signed case at all" },
  { kind: "no_case", title: "Campaigns spending with no case" },
  { kind: "expensive", title: "Campaigns at 2× the account's cost per case" },
] as const;

export function costPerCaseToSlack(
  report: CostPerCaseRow[],
  from: string,
  to: string,
  appUrl: string,
): { text: string; blocks: unknown[]; flagged: number } {
  const base = appUrl.replace(/\/$/, "");
  const ok = report.filter((r) => r.ok);
  const failed = report.filter((r) => !r.ok && r.error !== "No CallRail linked.");
  const flaggedIds = new Set<string>();

  const blocks: unknown[] = [
    { type: "header", text: { type: "plain_text", text: `Cost per case · ${shortDay(from)} – ${shortDay(to)}` } },
  ];
  const signed = ok.reduce((s, r) => s + r.result.signed, 0);
  const cost = ok.reduce((s, r) => s + r.result.cost, 0);
  blocks.push({
    type: "section",
    fields: [
      { type: "mrkdwn", text: `*Spend (${CPC_RULES.windowDays} days)*\n${usd(cost)}` },
      { type: "mrkdwn", text: `*Signed cases*\n${signed}${signed ? ` (${usd(cost / signed)} per case)` : ""}` },
    ],
  });

  for (const g of GROUPS) {
    const rows = ok
      .flatMap((r) => r.result.findings.filter((f) => f.kind === g.kind).map((f) => ({ r, f })))
      .sort((a, b) => b.f.cost - a.f.cost);
    if (!rows.length) continue;
    const lines = rows.slice(0, MAX_LINES).map(({ r, f }) => {
      flaggedIds.add(r.id);
      // The account's Overview over the same 90 days: each campaign shows its cases.
      const acct = `<${base}/ads/overview?account=${r.id}&status=all&from=${from}&to=${to}|${esc(r.name)}>`;
      return `• ${acct}${f.campaign ? ` — ${esc(f.campaign)}` : ""}  ${esc(f.text)}`;
    });
    for (const { r } of rows.slice(MAX_LINES)) flaggedIds.add(r.id);
    if (rows.length > MAX_LINES) lines.push(`…and ${rows.length - MAX_LINES} more`);
    blocks.push({ type: "divider" }, { type: "section", text: { type: "mrkdwn", text: clip(`*${g.title}*\n${lines.join("\n")}`) } });
  }

  const unplaced = ok.reduce((s, r) => s + r.result.signedUnplaced, 0);
  const notes: string[] = [];
  if (flaggedIds.size === 0) notes.push("Every campaign is within range of its account's cost per case.");
  if (unplaced) notes.push(`${unplaced} signed case${unplaced === 1 ? "" : "s"} had no campaign on the CallRail call — counted in the account totals only.`);
  if (failed.length) notes.push(`Couldn't read: ${failed.map((r) => esc(r.name)).join(", ")}.`);
  if (notes.length) blocks.push({ type: "section", text: { type: "mrkdwn", text: clip(notes.join("\n")) } });

  blocks.push({
    type: "context",
    elements: [
      {
        type: "mrkdwn",
        text: `${flaggedIds.size} of ${ok.length} accounts flagged · a case counts toward the campaign the caller first called from (per CallRail) · LSA, GMB and organic excluded · account names open their campaigns · read-only`,
      },
    ],
  });
  const summary = `${signed} signed on ${usd(cost)} in ${CPC_RULES.windowDays} days · ${flaggedIds.size} account${flaggedIds.size === 1 ? "" : "s"} flagged`;
  return { text: `Cost per case — ${summary}`, blocks, flagged: flaggedIds.size };
}
