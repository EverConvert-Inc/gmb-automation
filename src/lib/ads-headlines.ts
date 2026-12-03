// Headline suggestions for an account's best responsive search ad (/ads/brief).
// Pure: the prompt and the checks applied to whatever the model returns. The
// model (Gemini, via src/lib/gemini.ts) only drafts — every suggestion is
// re-checked here, and nothing is ever written to Google Ads; the operator
// copies what they like.
//
// Guardrails are about state-bar advertising rules for law firms, not taste:
// superlatives and comparative claims ("best", "#1", "top-rated"), outcome
// promises ("we win", "guaranteed"), and "specialist"/"expert" are the
// claims bar rules commonly restrict. They're refused outright rather than
// trusted to the prompt. This is a filter, not legal review.

export const HEADLINE_MAX = 30; // Google's RSA headline limit, characters
export const HEADLINES_WANTED = 3;

export const RISKY_CLAIMS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /\bbest\b|#\s?1\b|\bnumber one\b|\btop[\s-]?(rated|ranked)\b|\bleading\b|\bpremier\b/i, reason: "superlative claim" },
  { pattern: /\bguarantee(d|s)?\b|\bwe win\b|\bwin your case\b|\bmillions?\b|\brecovered\b/i, reason: "outcome promise" },
  { pattern: /\bspecialist|\bspecializ|\bexpert/i, reason: "specialist/expert claim" },
  { pattern: /\bcheapest\b|\blowest\b/i, reason: "comparative price claim" },
];

export type HeadlineContext = {
  firmName: string;
  campaignName: string;
  adGroupName: string;
  existingHeadlines: string[];
  convertingTerms: Array<{ term: string; conversions: number }>;
  conversions30: number;
  // Headlines suggested in earlier rounds for this account — not to repeat.
  previouslySuggested?: string[];
};

export type HeadlineSuggestion = { text: string; why: string };
export type RejectedHeadline = { text: string; reason: string };

export const HEADLINE_SYSTEM = [
  "You write Google Ads responsive search ad headlines for a US personal-injury law firm.",
  `Every headline must be at most ${HEADLINE_MAX} characters including spaces.`,
  "Never use superlatives or comparisons (best, #1, top-rated, leading, premier), outcome promises (guarantee, we win, millions recovered), or the words specialist, specialized or expert — state bar advertising rules restrict these.",
  "Do not invent facts about the firm (years in business, awards, case results, reviews, prices).",
  "Write in the language searchers actually used (the converting search terms) and use the location when the campaign has one.",
  "Each headline must say something the existing headlines don't already say.",
  'Return JSON only: {"headlines":[{"text":"...","why":"one short line on what gap it fills"}]} with 6 headlines.',
].join(" ");

export function headlinePrompt(c: HeadlineContext): string {
  return [
    `Firm: ${c.firmName}`,
    `Campaign: ${c.campaignName} · Ad group: ${c.adGroupName}`,
    `This ad drove ${c.conversions30} conversions in the last 30 days.`,
    `Existing headlines:\n${c.existingHeadlines.map((h) => `- ${h}`).join("\n") || "- (none)"}`,
    `Search terms that converted (last 30 days):\n${
      c.convertingTerms.map((t) => `- ${t.term} (${t.conversions})`).join("\n") || "- (none recorded)"
    }`,
    ...(c.previouslySuggested?.length
      ? [
          `Already suggested in earlier rounds — write different ones, with a different angle:\n${c.previouslySuggested
            .map((h) => `- ${h}`)
            .join("\n")}`,
        ]
      : []),
  ].join("\n\n");
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

// Keeps the first `HEADLINES_WANTED` suggestions that pass every check;
// returns the rest with why they were dropped.
export function checkHeadlines(
  raw: unknown,
  existing: string[],
  previouslySuggested: string[] = [],
): { kept: HeadlineSuggestion[]; rejected: RejectedHeadline[] } {
  const list = (raw as { headlines?: unknown })?.headlines;
  const items = Array.isArray(list) ? list : [];
  const seen = new Set(existing.map(norm));
  const earlier = new Set(previouslySuggested.map(norm));
  const kept: HeadlineSuggestion[] = [];
  const rejected: RejectedHeadline[] = [];
  for (const item of items) {
    const text = String((item as { text?: unknown })?.text ?? "").trim();
    const why = String((item as { why?: unknown })?.why ?? "").trim();
    if (!text) continue;
    const risky = RISKY_CLAIMS.find((r) => r.pattern.test(text));
    let reason: string | null = null;
    if (text.length > HEADLINE_MAX) reason = `${text.length} characters (max ${HEADLINE_MAX})`;
    else if (risky) reason = risky.reason;
    else if (seen.has(norm(text))) reason = "repeats an existing headline";
    else if (earlier.has(norm(text))) reason = "already suggested";
    if (reason || kept.length >= HEADLINES_WANTED) {
      if (reason) rejected.push({ text, reason });
      continue;
    }
    seen.add(norm(text));
    kept.push({ text, why });
  }
  return { kept, rejected };
}
