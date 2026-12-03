import { afterEach, describe, expect, it, vi } from "vitest";
import { streamText } from "./gemini";

function sseResponse(pieces: string[], status = 200): Response {
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (const p of pieces) c.enqueue(enc.encode(p));
      c.close();
    },
  });
  return new Response(body, { status, headers: { "content-type": "text/event-stream" } });
}

const event = (parts: Array<{ text: string; thought?: boolean }>) =>
  `data: ${JSON.stringify({ candidates: [{ content: { parts } }] })}\r\n\r\n`;

async function collect(gen: AsyncGenerator<string>): Promise<string[]> {
  const out: string[] = [];
  for await (const c of gen) out.push(c);
  return out;
}

describe("streamText", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("yields answer text across awkwardly split events, skipping thoughts and bad events", async () => {
    vi.stubEnv("GEMINI_API_KEY", "k");
    const whole = event([{ text: "Hodgins wasted " }]) + event([{ text: "(thinking)", thought: true }]) + "data: {not json}\r\n\r\n" + event([{ text: "$370." }]);
    const pieces = [whole.slice(0, 17), whole.slice(17, 60), whole.slice(60, 61), whole.slice(61)];
    vi.stubGlobal("fetch", vi.fn(async () => sseResponse(pieces)));
    const r = await streamText("sys", "user", { model: "m" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect((await collect(r.chunks)).join("")).toBe("Hodgins wasted $370.");
  });

  it("fails before streaming so the caller can fall back", async () => {
    vi.stubEnv("GEMINI_API_KEY", "k");
    vi.stubGlobal("fetch", vi.fn(async () => new Response('{"error":{"message":"model not found"}}', { status: 404 })));
    const r = await streamText("sys", "user", { model: "nope" });
    expect(r).toMatchObject({ ok: false });
    expect(!r.ok && r.error).toMatch(/^404/);
  });
});
