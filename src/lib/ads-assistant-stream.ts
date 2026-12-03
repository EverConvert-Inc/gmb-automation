// Shared by the assistant route and the chat — control markers in the
// streamed answer. NUL / SOH never appear in model text, so neither can be
// mistaken for part of an answer.

// Appended when the answer was cut off mid-way, followed by the reason.
export const STREAM_ERROR_MARK = "\u0000ERR:";

// What the server is doing right now, before the answer's first words:
// STATUS_MARK + text + "\n". The chat shows it in the thinking indicator.
export const STATUS_MARK = "\u0001";

export function statusLine(text: string): string {
  return `${STATUS_MARK}${text}\n`;
}

// Splits what has arrived into the latest status and the answer text so far.
export function splitStream(raw: string): { status: string | null; text: string } {
  let status: string | null = null;
  let rest = raw;
  while (rest.startsWith(STATUS_MARK)) {
    const end = rest.indexOf("\n");
    if (end === -1) return { status, text: "" }; // a status line still arriving
    status = rest.slice(1, end);
    rest = rest.slice(end + 1);
  }
  return { status, text: rest };
}
