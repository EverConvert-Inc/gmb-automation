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

export function quickReply(intent: Exclude<QuickIntent, null>): string {
  return intent === "greeting"
    ? "Hey — ask me about spend, calls, campaigns or search terms across the accounts."
    : "Anytime. Ask whenever you want numbers on an account.";
}
