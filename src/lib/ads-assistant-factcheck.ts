// Fact-check for the Google Ads assistant: every dollar figure an answer
// quotes is looked up in the DATA block the model was given. A figure that
// isn't there was either invented or calculated by the model (a total, a
// difference) — the chat shows it as unchecked instead of letting it pass as
// a fact. Pure.

export type FactCheck = {
  checked: number; // dollar figures in the answer
  matched: number;
  unmatched: string[]; // as written in the answer, e.g. "$6,937"
};

const MONEY = /\$\s?(\d[\d,]*)(?:\.(\d+))?/g;

function amounts(text: string): Array<{ raw: string; value: number }> {
  const out: Array<{ raw: string; value: number }> = [];
  for (const m of text.matchAll(MONEY)) {
    const whole = Number(m[1].replace(/,/g, ""));
    const value = m[2] ? Number(`${whole}.${m[2]}`) : whole;
    if (Number.isFinite(value)) out.push({ raw: m[0].replace(/\s/g, ""), value });
  }
  return out;
}

// The data writes whole dollars ("$1193"); an answer may write "$1,193" or
// round to the cent. A figure matches if it's within a dollar of one there.
export function factCheck(answer: string, data: string): FactCheck {
  const known = amounts(data).map((a) => a.value);
  const sorted = [...new Set(known)].sort((a, b) => a - b);
  const near = (v: number) => {
    let lo = 0;
    let hi = sorted.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (Math.abs(sorted[mid] - v) <= 1) return true;
      if (sorted[mid] < v) lo = mid + 1;
      else hi = mid - 1;
    }
    return false;
  };
  const found = amounts(answer);
  const unmatched = [...new Set(found.filter((f) => !near(f.value)).map((f) => f.raw))];
  return { checked: found.length, matched: found.filter((f) => near(f.value)).length, unmatched };
}
