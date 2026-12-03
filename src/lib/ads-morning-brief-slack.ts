import type { MorningBrief } from "./queries-ads-morning-brief";
import { BRIEF_SECTIONS } from "./ads-morning-brief";

const EMOJI = { red: ":red_circle:", amber: ":large_orange_circle:", green: ":large_green_circle:", muted: ":white_circle:" };

// The morning brief as a Slack message (incoming-webhook Block Kit). Pure.
// Only accounts with something to act on get a block; the quiet ones are
// counted. Slack caps a message at 50 blocks and a text block at 3,000
// characters, so long accounts are trimmed and the rest point to the page.

const MAX_ACCOUNT_BLOCKS = 40;
const MAX_TEXT = 2900;

const usd = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;
const conv = (n: number) => (Number.isInteger(Math.round(n * 10) / 10) ? String(Math.round(n)) : n.toFixed(1));

function day(iso: string): string {
  return new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-US", {
    timeZone: "UTC",
    weekday: "short",
    month: "short",
    day: "numeric",
  });
}

export function briefToSlack(b: MorningBrief, appUrl: string): { text: string; blocks: unknown[] } {
  const active = b.accounts.filter((a) => a.items.length > 0);
  const quiet = b.accounts.length - active.length;
  const link = `${appUrl.replace(/\/$/, "")}/ads/brief`;
  const summary = `${b.accounts.length} accounts spent ${usd(b.totals.spendYesterday)} yesterday and ${usd(b.totals.spend7)} this week for ${b.totals.calls7} calls. ${active.length} need${active.length === 1 ? "s" : ""} something.`;

  const blocks: unknown[] = [
    { type: "header", text: { type: "plain_text", text: `Google Ads morning brief — ${day(b.through)}` } },
    { type: "section", text: { type: "mrkdwn", text: summary } },
    { type: "divider" },
  ];

  for (const a of active.slice(0, MAX_ACCOUNT_BLOCKS)) {
    const lines = [
      `*${a.name}* — yesterday ${usd(a.spendYesterday)} (usual ${usd(a.spendUsual)}) · 7 days ${usd(a.spend7)}${a.calls7 !== null ? ` · ${a.calls7} calls` : ""} · ${conv(a.conv7)} Google conv`,
      ...BRIEF_SECTIONS.flatMap((sec) =>
        a.items.filter((x) => x.kind === sec.kind).map((x) => `${EMOJI[sec.tone]} ${sec.title}: ${x.text}`),
      ),
    ];
    let text = lines.join("\n");
    if (text.length > MAX_TEXT) text = `${text.slice(0, MAX_TEXT)}…`;
    blocks.push({ type: "section", text: { type: "mrkdwn", text } });
  }
  if (active.length > MAX_ACCOUNT_BLOCKS) {
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: `…and ${active.length - MAX_ACCOUNT_BLOCKS} more accounts on the page.` },
    });
  }
  if (active.length === 0) {
    blocks.push({ type: "section", text: { type: "mrkdwn", text: "Nothing to pause, no cost spikes, nothing to scale." } });
  }
  blocks.push({
    type: "context",
    elements: [
      {
        type: "mrkdwn",
        text: `${quiet} account${quiet === 1 ? "" : "s"} with nothing flagged · <${link}|Open the brief> (headline suggestions are there) · suggestions only, nothing was changed in Google Ads`,
      },
    ],
  });

  return { text: `Google Ads morning brief — ${summary}`, blocks };
}
