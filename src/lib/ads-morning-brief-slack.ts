import type { MorningBrief } from "./queries-ads-morning-brief";
import { BRIEF_SECTIONS } from "./ads-morning-brief";

// The morning brief as a Slack message (incoming-webhook Block Kit). Pure.
//
// Grouped by what to do, not by account: the first version repeated one long
// sentence per account and read as a wall of text. Each section is one block
// of short lines — account name (linked to its overview) and the finding —
// biggest dollars first, under a heading and a one-line hint saying what to
// check. Totals are one line per period; quiet accounts are only counted. Slack caps a message at 50 blocks and a text block at
// 3,000 characters, so long sections are cut with a pointer to the page.

const MAX_LINES_PER_SECTION = 12;
const MAX_TEXT = 2900;

const usd = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;

function day(iso: string): string {
  return new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-US", {
    timeZone: "UTC",
    weekday: "short",
    month: "short",
    day: "numeric",
  });
}

// The morning the brief is for: the day after the last complete day it covers.
function nextDay(iso: string): string {
  const t = new Date(`${iso}T12:00:00Z`);
  t.setUTCDate(t.getUTCDate() + 1);
  return t.toISOString().slice(0, 10);
}

function shortDay(iso: string): string {
  return new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", month: "short", day: "numeric" });
}

function yesterdayLine(b: MorningBrief): string {
  return `*Yesterday (${day(b.through)}):* ${usd(b.totals.spendYesterday)} spent`;
}

// Opportunities only once every account's week is counted — a half-counted
// number would read as a real total. Signed is by call date and intake tags
// it days later, so a recent week's count still grows: "none yet", not 0.
function weekLine(b: MorningBrief): string {
  const t = b.totals;
  const each = (n: number) => (n ? ` (${usd(t.spend7 / n)} each)` : "");
  const parts = [`${usd(t.spend7)} spent`, `${t.calls7.toLocaleString("en-US")} first-time calls`];
  if (t.opps7 !== null) parts.push(`${t.opps7} ${t.opps7 === 1 ? "opportunity" : "opportunities"}${each(t.opps7)}`);
  parts.push(t.signed7 ? `${t.signed7} signed${each(t.signed7)}` : "no signed cases yet");
  return `*Last 7 days (${shortDay(b.windowFrom)} – ${shortDay(b.through)}):* ${parts.join(" · ")}`;
}

// Slack mrkdwn treats & < > as control characters in text.
const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function briefToSlack(b: MorningBrief, appUrl: string): { text: string; blocks: unknown[] } {
  const base = appUrl.replace(/\/$/, "");
  const link = `${base}/ads/brief`;
  const active = b.accounts.filter((a) => a.items.length > 0);
  const quiet = b.accounts.length - active.length;

  const blocks: unknown[] = [
    // Titled by the morning it's sent (Mon), with the day it reports named
    // (Sun) — "Sun, Dec 6" in the title read as a day-old post.
    { type: "header", text: { type: "plain_text", text: `Google Ads morning brief · ${day(nextDay(b.through))}` } },
    // Two plain lines, one per period — a two-column grid of figures mixed
    // yesterday and 7-day numbers with nothing saying which was which.
    { type: "section", text: { type: "mrkdwn", text: `${yesterdayLine(b)}\n${weekLine(b)}` } },
  ];

  for (const sec of BRIEF_SECTIONS) {
    const rows = active
      .flatMap((a) => a.items.filter((x) => x.kind === sec.kind).map((x) => ({ a, x })))
      .sort((p, q) => q.x.dollars - p.x.dollars);
    if (rows.length === 0) continue;
    const lines = rows
      .slice(0, MAX_LINES_PER_SECTION)
      .map(({ a, x }) => `• <${base}/ads/overview?account=${a.clientId}|${esc(a.name)}>  ${esc(x.short)}`);
    if (rows.length > MAX_LINES_PER_SECTION) lines.push(`…${rows.length - MAX_LINES_PER_SECTION} more on the page`);
    let text = `*${sec.title}*\n_${esc(sec.hint)}_\n${lines.join("\n")}`;
    if (text.length > MAX_TEXT) text = `${text.slice(0, MAX_TEXT)}…`;
    blocks.push({ type: "divider" }, { type: "section", text: { type: "mrkdwn", text } });
  }

  if (active.length === 0) {
    blocks.push({ type: "section", text: { type: "mrkdwn", text: "Nothing to act on today." } });
  }

  blocks.push({
    type: "context",
    elements: [
      {
        type: "mrkdwn",
        text: `${quiet} other account${quiet === 1 ? "" : "s"}: nothing unusual · <${link}|Open the full brief>`,
      },
    ],
  });

  const summary = `${usd(b.totals.spendYesterday)} on ${day(b.through)}, ${usd(b.totals.spend7)} in 7 days · ${active.length} account${active.length === 1 ? "" : "s"} flagged`;
  return { text: `Google Ads morning brief · ${day(nextDay(b.through))} — ${summary}`, blocks };
}
