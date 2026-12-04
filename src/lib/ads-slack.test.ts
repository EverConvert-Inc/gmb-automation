import { describe, expect, it, vi } from "vitest";
import { DEFAULT_ADS_SLACK_CHANNEL, postAdsSlack } from "./ads-slack";

const msg = { text: "hi", blocks: [] };
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("postAdsSlack", () => {
  it("posts as the bot to the ads channel by id", async () => {
    const f = vi.fn().mockResolvedValue(json({ ok: true }));
    const r = await postAdsSlack(msg, { SLACK_BOT_TOKEN: "xoxb-1" } as never, f);
    expect(r).toEqual({ sent: true, via: "bot" });
    const [url, init] = f.mock.calls[0];
    expect(url).toBe("https://slack.com/api/chat.postMessage");
    expect(init.headers.authorization).toBe("Bearer xoxb-1");
    expect(JSON.parse(init.body).channel).toBe(DEFAULT_ADS_SLACK_CHANNEL);
  });

  it("explains Slack's errors (HTTP 200 with ok:false)", async () => {
    const f = vi.fn().mockResolvedValue(json({ ok: false, error: "not_in_channel" }));
    const r = await postAdsSlack(msg, { SLACK_BOT_TOKEN: "xoxb-1" } as never, f);
    expect(r.sent).toBe(false);
    if (!r.sent) expect(r.reason).toContain("invite the bot");
  });

  it("falls back to the webhook, and does nothing when neither is set", async () => {
    const f = vi.fn().mockResolvedValue(new Response("ok"));
    expect(await postAdsSlack(msg, { ADS_BRIEF_SLACK_WEBHOOK_URL: "https://hooks.slack.test/x" } as never, f)).toEqual({
      sent: true,
      via: "webhook",
    });
    expect(await postAdsSlack(msg, {} as never, f)).toMatchObject({ sent: false, status: 200 });
  });
});
