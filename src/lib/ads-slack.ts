// Posts the Google Ads messages (morning brief, weekly tracking check) to the
// ads channel.
//
// Preferred: the existing Slack bot's token (SLACK_BOT_TOKEN, scope chat:write)
// posting to a channel by id via chat.postMessage — one bot, any channel, no
// webhook per channel. The bot must be a member of the channel (/invite it).
// Fallback: the ADS_BRIEF_SLACK_WEBHOOK_URL incoming webhook.

// The ads channel (given by the user, Dec 2026). Not a secret.
export const DEFAULT_ADS_SLACK_CHANNEL = "C0CP4PVJUQN";

export type SlackMessage = { text: string; blocks: unknown[] };
export type SlackPostResult =
  | { sent: true; via: "bot" | "webhook" }
  | { sent: false; reason: string; status: number };

export function adsSlackConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.SLACK_BOT_TOKEN?.trim() || env.ADS_BRIEF_SLACK_WEBHOOK_URL?.trim());
}

export async function postAdsSlack(
  message: SlackMessage,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<SlackPostResult> {
  const token = env.SLACK_BOT_TOKEN?.trim();
  if (token) {
    const channel = env.ADS_SLACK_CHANNEL_ID?.trim() || DEFAULT_ADS_SLACK_CHANNEL;
    const res = await fetchImpl("https://slack.com/api/chat.postMessage", {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8", authorization: `Bearer ${token}` },
      body: JSON.stringify({ channel, text: message.text, blocks: message.blocks, unfurl_links: false }),
    });
    const body = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
    if (res.ok && body?.ok) return { sent: true, via: "bot" };
    const error = body?.error ?? `HTTP ${res.status}`;
    const hint =
      error === "not_in_channel" || error === "channel_not_found"
        ? ` — invite the bot to the channel (/invite @your-bot in ${channel})`
        : error === "missing_scope"
          ? " — the bot needs the chat:write scope"
          : error === "invalid_auth" || error === "not_authed"
            ? " — SLACK_BOT_TOKEN is wrong (use the xoxb- Bot User OAuth Token)"
            : "";
    return { sent: false, reason: `Slack: ${error}${hint}`, status: 502 };
  }
  const webhook = env.ADS_BRIEF_SLACK_WEBHOOK_URL?.trim();
  if (!webhook) return { sent: false, reason: "SLACK_BOT_TOKEN not set", status: 200 };
  const res = await fetchImpl(webhook, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(message),
  });
  if (res.ok) return { sent: true, via: "webhook" };
  const text = await res.text().catch(() => "");
  return { sent: false, reason: `Slack ${res.status}: ${text.slice(0, 300)}`, status: 502 };
}
