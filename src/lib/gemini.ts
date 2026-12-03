// Minimal Gemini REST client. Deliberately no SDK dependency — this makes
// one JSON POST and needs nothing else.
//
// PRIVACY: callers send legal intake conversations through this. The PAID
// tier must be used; Google's own docs state free-tier content is "used to
// improve our products" while paid-tier content is not. A key on the free
// tier would quietly leak client intake content into training data.
const DEFAULT_MODEL = process.env.GEMINI_MODEL ?? "gemini-3.8-flash";
const BASE = "https://generativelanguage.googleapis.com/v1beta";

export type GeminiResult =
  | { ok: true; text: string }
  | { ok: false; error: string };

export async function generateJson(
  systemInstruction: string,
  userText: string,
  // temperature: 0 (default) = the same answer every run — what the LSA
  // rating needs; drafting (headlines) passes more so a regenerate differs.
  opts?: { model?: string; timeoutMs?: number; temperature?: number },
): Promise<GeminiResult> {
  const key = process.env.GEMINI_API_KEY;
  if (!key) return { ok: false, error: "GEMINI_API_KEY not set" };
  const model = opts?.model ?? DEFAULT_MODEL;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts?.timeoutMs ?? 30_000);
  try {
    const res = await fetch(`${BASE}/models/${model}:generateContent?key=${key}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemInstruction }] },
        contents: [{ role: "user", parts: [{ text: userText }] }],
        generationConfig: {
          // Deterministic: the same conversation must not produce a
          // different rating between runs, or a dry run proves nothing
          // about what a real run would submit.
          temperature: opts?.temperature ?? 0,
          responseMimeType: "application/json",
        },
      }),
    });
    const body = await res.text();
    if (!res.ok) return { ok: false, error: `${res.status} ${body.slice(0, 400)}` };
    const parsed = JSON.parse(body) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const text = parsed.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!text) return { ok: false, error: `no text in response: ${body.slice(0, 300)}` };
    return { ok: true, text };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: msg };
  } finally {
    clearTimeout(timer);
  }
}

export const GEMINI_MODEL = DEFAULT_MODEL;

// Streaming plain-text generation (Server-Sent Events): yields the answer's
// text as Gemini writes it. Used by the Google Ads assistant chat. A request
// that fails before any text arrives returns { ok: false } so the caller can
// fall back to another model; thought-summary parts are never forwarded.
export type GeminiStream =
  | { ok: true; chunks: AsyncGenerator<string, void, void> }
  | { ok: false; error: string };

export async function streamText(
  systemInstruction: string,
  userText: string,
  opts?: { model?: string; timeoutMs?: number },
): Promise<GeminiStream> {
  const key = process.env.GEMINI_API_KEY;
  if (!key) return { ok: false, error: "GEMINI_API_KEY not set" };
  const model = opts?.model ?? DEFAULT_MODEL;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts?.timeoutMs ?? 90_000);
  let res: Response;
  try {
    res = await fetch(`${BASE}/models/${model}:streamGenerateContent?alt=sse&key=${key}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemInstruction }] },
        contents: [{ role: "user", parts: [{ text: userText }] }],
        generationConfig: { temperature: 0.2 },
      }),
    });
  } catch (err) {
    clearTimeout(timer);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  if (!res.ok || !res.body) {
    clearTimeout(timer);
    const body = await res.text().catch(() => "");
    return { ok: false, error: `${res.status} ${body.slice(0, 400)}` };
  }
  const reader = res.body.getReader();
  async function* chunks(): AsyncGenerator<string, void, void> {
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        // SSE events are separated by a blank line; each carries "data: {json}".
        let cut: number;
        while ((cut = buffer.search(/\r?\n\r?\n/)) !== -1) {
          const event = buffer.slice(0, cut);
          buffer = buffer.slice(cut).replace(/^\r?\n\r?\n/, "");
          for (const line of event.split(/\r?\n/)) {
            if (!line.startsWith("data:")) continue;
            const payload = line.slice(5).trim();
            if (!payload || payload === "[DONE]") continue;
            try {
              const parsed = JSON.parse(payload) as {
                candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
              };
              for (const part of parsed.candidates?.[0]?.content?.parts ?? []) {
                if (part.text && !part.thought) yield part.text;
              }
            } catch {
              // A malformed event is skipped, not fatal.
            }
          }
        }
      }
    } finally {
      clearTimeout(timer);
      reader.releaseLock();
    }
  }
  return { ok: true, chunks: chunks() };
}
