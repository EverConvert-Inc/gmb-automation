import type { FactCheck } from "./ads-assistant-factcheck";

// Shared by the assistant route and the chat — control markers in the
// streamed answer, and the source-marker syntax. NUL / SOH / STX never appear
// in model text, so none can be mistaken for part of an answer. Pure (safe to
// import in the browser).

// Appended when the answer was cut off mid-way, followed by the reason.
export const STREAM_ERROR_MARK = "\u0000ERR:";

// What the server is doing right now, before the answer's first words:
// STATUS_MARK + text + "\n". The chat shows it in the thinking indicator.
export const STATUS_MARK = "\u0001";

// Sent after the answer: its fact-check and the sources it cited, as JSON.
export const META_MARK = "\u0002";

// Source markers as the model writes them after a claim: [P], [A3], [T12]…
export const SOURCE_MARKER = /\[([A-Z]{1,2}\d{0,3})\]/g;

export type CitedSource = { id: string; kind: string; title: string; url: string };
export type AnswerMeta = { check: FactCheck; sources: CitedSource[] };

export function statusLine(text: string): string {
  return `${STATUS_MARK}${text}\n`;
}

// Splits what has arrived into the latest status, the answer text so far,
// and (once the answer is complete) its meta.
export function splitStream(raw: string): { status: string | null; text: string; meta: AnswerMeta | null } {
  let status: string | null = null;
  let rest = raw;
  let meta: AnswerMeta | null = null;
  const c = rest.indexOf(META_MARK);
  if (c !== -1) {
    try {
      meta = JSON.parse(rest.slice(c + 1)) as AnswerMeta;
    } catch {
      meta = null; // still arriving
    }
    rest = rest.slice(0, c);
  }
  while (rest.startsWith(STATUS_MARK)) {
    const end = rest.indexOf("\n");
    if (end === -1) return { status, text: "", meta }; // a status line still arriving
    status = rest.slice(1, end);
    rest = rest.slice(end + 1);
  }
  return { status, text: rest, meta };
}

// The answer without its source markers (for grading and copying).
export function stripSourceMarkers(text: string): string {
  return text.replace(/\s?\[[A-Z]{1,2}\d{0,3}\]/g, "");
}
