import { beforeEach, describe, expect, it, vi } from "vitest";

const buildAssistantContext = vi.fn(async () => ({ text: "DATA", portfolio: [], through: "2026-12-02" }));
const streamText = vi.fn();
vi.mock("@/lib/ads-assistant-context", () => ({ buildAssistantContext }));
vi.mock("@/lib/gemini", () => ({ streamText }));
vi.mock("@/lib/leads/sync", () => ({ stringifyError: (e: unknown) => String(e) }));

const { POST } = await import("./route");

const ask = (text: string) =>
  POST(new Request("http://x/api/ads/ask", { method: "POST", body: JSON.stringify({ messages: [{ role: "user", text }] }) }));

async function* gen(parts: string[]) {
  for (const p of parts) yield p;
}

describe("POST /api/ads/ask", () => {
  beforeEach(() => {
    buildAssistantContext.mockClear();
    streamText.mockReset();
  });

  it("answers 'okay thanks' instantly — no data load, no model call", async () => {
    const res = await ask("okay thanks");
    expect(await res.text()).toBe("Anytime.");
    expect(res.headers.get("x-ads-quick")).toBe("1");
    expect(buildAssistantContext).not.toHaveBeenCalled();
    expect(streamText).not.toHaveBeenCalled();
  });

  it("streams real status lines, then the answer", async () => {
    streamText.mockResolvedValue({ ok: true, chunks: gen(["Hodgins ", "wasted $370."]) });
    const res = await ask("Which accounts wasted the most this week?");
    expect(await res.text()).toBe(
      '\u0001Reading the accounts…\n\u0001Thinking it through…\nHodgins wasted $370.\u0002{"checked":1,"matched":0,"unmatched":["$370"]}',
    );
    expect(buildAssistantContext).toHaveBeenCalledOnce();
  });

  it("falls back to the stable model when the first fails before any text", async () => {
    streamText
      .mockResolvedValueOnce({ ok: false, error: "404 model not found" })
      .mockResolvedValueOnce({ ok: true, chunks: gen(["ok"]) });
    const res = await ask("Where should we add budget?");
    expect((await res.text()).split("\u0002")[0].endsWith("ok")).toBe(true);
    expect(streamText.mock.calls.map((c) => (c[2] as { model: string }).model)).toEqual(["gemini-4-hydrogen", "gemini-3.8-flash"]);
  });

  it("ends with an error marker when both models fail", async () => {
    streamText.mockResolvedValue({ ok: false, error: "503" });
    const res = await ask("Where should we add budget?");
    expect(await res.text()).toContain("\u0000ERR:Gemini: 503");
  });
});
