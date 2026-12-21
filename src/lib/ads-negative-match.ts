// Does a negative keyword block a search term? Pure — shared by the sync
// (which stamps each stored term with the negative that blocks it), the
// send-to-negatives check, and the browser (which warns when a negative
// about to be added would also block a term that brings leads).
//
// Google's rules for NEGATIVE keywords, which are stricter than for
// positive ones — negatives never match synonyms, plurals or other close
// variants:
//   EXACT  — the search is exactly these words, in this order.
//   PHRASE — the search contains these words together, in this order.
//   BROAD  — the search contains every one of these words, in any order.
// Case and most punctuation are ignored, and only the first 16 words of a
// search are looked at.
//
// One thing Google does that this can't: since mid-2024 a negative also
// blocks misspellings of itself ("yiutube" for "youtube"). There is no way
// to reproduce Google's spelling model, so a misspelled search reads as
// open here even though Google already blocks it. That errs on the safe
// side — a term is never called blocked when it isn't.

export type NegativeMatchType = "EXACT" | "PHRASE" | "BROAD";
export type NegativeLevel = "campaign" | "ad_group" | "list";

export type Negative = {
  level: NegativeLevel;
  campaignId: string; // level campaign (and ad_group, when known)
  adGroupId: string; // level ad_group
  sharedSetId: string; // level list
  text: string;
  matchType: NegativeMatchType;
};

export type NegativeList = { name: string; campaignIds: Set<string>; accountLevel: boolean };

// Lower-cased words. Anything that isn't a letter, digit, &, apostrophe or
// hyphen separates words; a keyword's own match-type marks ([ ] " +) go
// with the rest of the punctuation.
// An apostrophe or hyphen only counts inside a word ("women's", "t-shirt"):
// on its own, or at a word's edge ('personal injury', slip - fall), it is
// punctuation like the rest.
export function termWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[’`]/g, "'")
    .split(/[^\p{L}\p{N}&'-]+/u)
    .map((w) => w.replace(/^['-]+|['-]+$/g, ""))
    .filter(Boolean);
}

// Google matches negatives against the first 16 words of a search only.
export const NEGATIVE_WORD_LIMIT = 16;

export function negativeMatches(negativeWords: string[], matchType: NegativeMatchType, allWords: string[]): boolean {
  const n = negativeWords.length;
  if (n === 0 || n > allWords.length) return false;
  if (matchType === "EXACT") return n === allWords.length && negativeWords.every((w, i) => w === allWords[i]);
  const words = allWords.length > NEGATIVE_WORD_LIMIT ? allWords.slice(0, NEGATIVE_WORD_LIMIT) : allWords;
  if (matchType === "PHRASE") {
    for (let start = 0; start + n <= words.length; start++) {
      let ok = true;
      for (let i = 0; i < n; i++) {
        if (words[start + i] !== negativeWords[i]) {
          ok = false;
          break;
        }
      }
      if (ok) return true;
    }
    return false;
  }
  return negativeWords.every((w) => words.includes(w));
}

type Indexed = { negative: Negative; words: string[] };
export type NegativeIndex = Map<string, Indexed[]>;

// Every match type needs all of a negative's words in the search, so a
// negative can only block terms containing its first word — index by it.
export function buildNegativeIndex(negatives: Negative[]): NegativeIndex {
  const index: NegativeIndex = new Map();
  for (const negative of negatives) {
    const words = termWords(negative.text);
    if (words.length === 0) continue;
    const list = index.get(words[0]);
    if (list) list.push({ negative, words });
    else index.set(words[0], [{ negative, words }]);
  }
  return index;
}

// Where a term was shown. adGroupId is empty for Performance Max.
export type Occurrence = { campaignId: string; adGroupId: string };

function applies(n: Negative, at: Occurrence, lists: Map<string, NegativeList>): boolean {
  if (n.level === "campaign") return n.campaignId === at.campaignId;
  if (n.level === "ad_group") return at.adGroupId !== "" && n.adGroupId === at.adGroupId;
  const list = lists.get(n.sharedSetId);
  return !!list && (list.accountLevel || list.campaignIds.has(at.campaignId));
}

// The first negative that blocks `term` where it was shown, or null. Ad
// group negatives are preferred over campaign ones over lists only for a
// stable answer — any one of them blocks.
export function blockingNegative(
  index: NegativeIndex,
  lists: Map<string, NegativeList>,
  term: string,
  at: Occurrence,
): Negative | null {
  const words = termWords(term);
  let best: Negative | null = null;
  const rank = (n: Negative) => (n.level === "ad_group" ? 0 : n.level === "campaign" ? 1 : 2);
  for (const first of new Set(words)) {
    for (const c of index.get(first) ?? []) {
      if (!applies(c.negative, at, lists)) continue;
      if (!negativeMatches(c.words, c.negative.matchType, words)) continue;
      if (!best || rank(c.negative) < rank(best)) best = c.negative;
    }
  }
  return best;
}

const MATCH_LABEL: Record<NegativeMatchType, string> = { EXACT: "exact", PHRASE: "phrase", BROAD: "broad" };

// '"geico claims" phrase · list Competitors'
export function describeNegative(n: Negative, lists: Map<string, NegativeList>): string {
  const where =
    n.level === "list"
      ? `list ${lists.get(n.sharedSetId)?.name ?? "(unnamed)"}`
      : n.level === "campaign"
        ? "campaign negative"
        : "ad group negative";
  return `"${n.text}" ${MATCH_LABEL[n.matchType]} · ${where}`;
}

// Would a negative about to be added also block this term? Used for the
// conflict warning, where the destination is already known to apply.
export function wouldBlock(negativeText: string, matchType: NegativeMatchType, term: string): boolean {
  return negativeMatches(termWords(negativeText), matchType, termWords(term));
}
