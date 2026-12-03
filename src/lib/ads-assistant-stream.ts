import type { FactCheck } from "./ads-assistant-factcheck";

// Shared by the assistant route and the chat — control markers in the
// streamed answer. NUL / SOH never appear in model text, so neither can be
// mistaken for part of an answer.

// Appended when the answer was cut off mid-way, followed by the reason.
export const STREAM_ERROR_MARK = "\u0000ERR:";

// What the server is doing right now, before the answer's first words:
// STATUS_MARK + text + "\n". The chat shows it in the thinking indicator.
export const STATUS_MARK = "\u0001";

// Sent after the answer: the fact-check of its dollar figures, as JSON.
export const CHECK_MARK = "\u0002";

export function statusLine(text: string): string {
  return `${STATUS_MARK}${text}\n`;
}

// Splits what has arrived into the latest status, the answer text so far,
// and (once the answer is complete) its fact-check.
export function splitStream(raw: string): { status: string | null; text: string; check: FactCheck | null } {
  let status: string | null = null;
  let rest = raw;
  let check: FactCheck | null = null;
  const c = rest.indexOf(CHECK_MARK);
  if (c !== -1) {
    try {
      check = JSON.parse(rest.slice(c + 1)) as FactCheck;
    } catch {
      check = null; // still arriving
    }
    rest = rest.slice(0, c);
  }
  while (rest.startsWith(STATUS_MARK)) {
    const end = rest.indexOf("\n");
    if (end === -1) return { status, text: "", check }; // a status line still arriving
    status = rest.slice(1, end);
    rest = rest.slice(end + 1);
  }
  return { status, text: rest, check };
}
