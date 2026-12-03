// Messages to the Google Ads assistant that aren't questions about the
// accounts — "okay thanks", "bet", "hi" — get an instant short reply, with no
// data load and no model call. Only messages made up entirely of these words
// count; anything with a real word in it ("thanks, and McDougall?") goes to
// the model as usual.

const ACK = new Set([
  "ok", "okay", "k", "kk", "thanks", "thank", "you", "thx", "ty", "cool", "great", "nice", "perfect", "awesome",
  "got", "it", "bet", "sounds", "good", "appreciate", "cheers", "sweet", "word", "yep", "yes", "yeah", "alright",
  "right", "makes", "sense", "noted", "dope", "much", "so", "lol", "ight",
]);
const GREETING = new Set(["hi", "hey", "hello", "yo", "sup", "morning", "good", "afternoon", "evening", "there"]);

export type QuickIntent = "ack" | "greeting" | null;

function words(text: string): string[] {
  return text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
}

export function quickIntent(text: string): QuickIntent {
  const w = words(text);
  if (w.length === 0) return text.trim() ? "ack" : null; // an emoji or "!" on its own
  if (w.length > 6) return null;
  if (w.every((x) => GREETING.has(x)) && w.some((x) => x !== "good" && x !== "there")) return "greeting";
  if (w.every((x) => ACK.has(x)) && !w.every((x) => x === "you" || x === "it" || x === "so" || x === "much")) return "ack";
  return null;
}

const ACK_REPLIES = ["Anytime.", "You got it.", "Glad that helps.", "Anytime — ask whenever you want numbers on an account."];
const GREETING_REPLIES = [
  "Hey — ask me about spend, calls, campaigns or search terms across the accounts.",
  "Hi! What do you want to know about the accounts?",
];
const QUICK = new Set([...ACK_REPLIES, ...GREETING_REPLIES, "👍"]);

// A short reply that doesn't repeat itself: if the last answer was already
// small talk, just "👍"; otherwise the next line in the pool, never the same
// as the previous one.
export function quickReply(intent: Exclude<QuickIntent, null>, previousReplies: string[] = []): string {
  const last = previousReplies[previousReplies.length - 1];
  if (last !== undefined && QUICK.has(last)) return "👍";
  const pool = intent === "greeting" ? GREETING_REPLIES : ACK_REPLIES;
  const used = previousReplies.filter((r) => pool.includes(r)).length;
  return pool[used % pool.length];
}

export function isQuickReply(text: string): boolean {
  return QUICK.has(text);
}
