import type { MorningBrief } from "./queries-ads-morning-brief";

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
  const active = b.accounts.filter((a) => a.pause.length > 0 || a.costUp || a.scale);
  const quiet = b.accounts.length - active.length;
  const link = `${appUrl.replace(/\/$/, "")}/ads/brief`;
  const summary = `Spent ${usd(b.totals.spendYesterday)} yesterday, ${usd(b.totals.spend7)} in 7 days · ${conv(b.totals.conv7)} conversions · ${b.totals.calls7} calls · ${b.totals.signed7} signed`;

  const blocks: unknown[] = [
    { type: "header", text: { type: "plain_text", text: `Google Ads morning brief — ${day(b.through)}` } },
    { type: "section", text: { type: "mrkdwn", text: summary } },
    { type: "divider" },
  ];

  for (const a of active.slice(0, MAX_ACCOUNT_BLOCKS)) {
    const lines = [
      `*${a.name}* — yesterday ${usd(a.spendYesterday)} · 7 days ${usd(a.spend7)} · ${conv(a.conv7)} conv${a.signed7 !== null ? ` · ${a.signed7} signed` : ""}`,
      ...a.pause.map((p) => `:red_circle: Pause: ${p.text}`),
      ...(a.costUp ? [`:large_orange_circle: ${a.costUp.text}`] : []),
      ...(a.scale ? [`:large_green_circle: Scale: ${a.scale}`] : []),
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
