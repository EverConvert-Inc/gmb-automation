// Dry run for automated LSA message replies. NOTHING in this file calls
// AppendLeadConversation — it records what it WOULD reply, stored to
// lsa_lead_replies (status "proposed"), so the take/decline decision can be
// reviewed on /lsa/replies before anything is sent.
//
// A MESSAGE lead carries the customer's own text in its conversation, so the
// message IS the evidence — no call to find, no transcript, no matching.
//
// AUTHORITY = the firm's own intake policy (lsaClients.intakePolicy), in their
// own words: what matters they take and what they decline. Google's LSA
// service list is deliberately NOT used. After the LSA->PMax migration the Ads
// API returns the whole category CATALOG (every service in the category, all
// flagged enabled) off a now-paused campaign, not the firm's actual selection
// — confirmed live against a real account — so it over-reports and would make
// the bot "take" matters the firm declines (e.g. assault). The policy is the
// source of truth; a firm with no policy configured is skipped, never guessed.
import { eq } from "drizzle-orm";
import { db } from "./db/client";
import { lsaClients, lsaLeadReplies, oauthCredentials } from "./db/schema";
import { decryptString } from "./crypto";
import { getCustomer } from "./google-ads";
import { generateJson, GEMINI_MODEL } from "./gemini";
import { easternWallClockToDate } from "./date-utils";

export type ReplyAction = "take" | "decline" | "skip";
export type IntakeFit = "yes" | "no" | "unclear";

export type ReplyNotJudgedReason = "no_message" | "model_error" | "model_unparseable";

// Generic, firm-neutral v1 copy. Per-firm name / phone / tone is a later
// refinement — these are deliberately safe to send to anyone.
export const TAKE_REPLY =
  "Thanks for reaching out — yes, this is something we can help with. " +
  "We'll call you as soon as possible. If it's easier, feel free to call us directly.";

export const DECLINE_REPLY =
  "Thanks for reaching out. Unfortunately this isn't a matter we're able to help " +
  "with, so we won't be able to assist you. We wish you the best of luck.";

// The model renders the two canonical messages in the client's own language
// (verbatim English when they wrote in English); `localized` carries those.
// We fall back to the English original whenever the localized text is missing
// or blank, so a translation failure degrades to a correct English reply
// rather than an empty one.
function cleanLocalized(v: string | null | undefined): string | null {
  const s = (v ?? "").trim();
  return s.length > 0 ? s : null;
}

export function replyTextFor(
  action: ReplyAction,
  localized?: { take?: string | null; decline?: string | null },
): string | null {
  if (action === "take") return cleanLocalized(localized?.take) ?? TAKE_REPLY;
  if (action === "decline") return cleanLocalized(localized?.decline) ?? DECLINE_REPLY;
  return null; // skip -> no automatic reply
}

const VALID_CLASSIFICATIONS = new Set([
  "GENUINE",
  "SPAM",
  "SOLICITATION",
  "DUPLICATE",
  "NOT_READY_TO_BOOK",
]);

export type ReplyClassification = {
  // A short phrase of what the person wants.
  matter: string;
  classification: string;
  // Whether the matter fits the firm's intake policy. Only meaningful for
  // GENUINE; judged by the model against the policy text, decision made in code.
  fitsIntake: IntakeFit;
  reasoning: string;
  // The language the client wrote in (e.g. "English", "Spanish"), for display.
  language: string;
  // The two canonical replies rendered in the client's language. Blank (fall
  // back to the English original) when the client wrote in English or the
  // translation failed.
  takeReply: string;
  declineReply: string;
};

function normalizeFit(v: unknown): IntakeFit {
  const s = String(v ?? "").toLowerCase().trim();
  if (s === "yes" || s === "true") return "yes";
  if (s === "no" || s === "false") return "no";
  return "unclear";
}

export function parseReplyClassification(raw: string): ReplyClassification | null {
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch {
    const m = raw.match(/\{[\s\S]*\}/);
    if (!m) return null;
    try {
      obj = JSON.parse(m[0]);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== "object") return null;
  const o = obj as Record<string, unknown>;
  const classification = String(o.classification ?? "").toUpperCase();
  if (!VALID_CLASSIFICATIONS.has(classification)) return null;
  return {
    matter: String(o.matter ?? "").slice(0, 300),
    classification,
    fitsIntake: normalizeFit(o.fits_intake ?? o.fitsIntake),
    reasoning: String(o.reasoning ?? "").slice(0, 1000),
    language: String(o.language ?? "English").slice(0, 40) || "English",
    takeReply: String(o.take_reply ?? o.takeReply ?? "").slice(0, 800),
    declineReply: String(o.decline_reply ?? o.declineReply ?? "").slice(0, 800),
  };
}

// The take/decline/skip rule. The model identifies the contact and whether it
// fits the firm's policy; this code owns the decision so it stays auditable.
export function decideReply(c: ReplyClassification): { action: ReplyAction; reason: string } {
  switch (c.classification) {
    case "SPAM":
      return { action: "decline", reason: "spam" };
    case "SOLICITATION":
      return { action: "decline", reason: "solicitation" };
    case "DUPLICATE":
      return { action: "skip", reason: "duplicate_or_existing_client" };
    case "NOT_READY_TO_BOOK":
      return { action: "skip", reason: "genuine_not_ready" };
  }
  // GENUINE — turns entirely on whether it fits what the firm takes.
  if (c.fitsIntake === "yes") return { action: "take", reason: "fits_intake" };
  if (c.fitsIntake === "no") return { action: "decline", reason: "outside_intake" };
  return { action: "skip", reason: "intake_unclear" };
}

function replySystemInstruction(intakePolicy: string): string {
  return `You read a Local Services Ads message from a prospective client to a law firm and do three things: classify the contact, decide whether it is a matter the firm actually takes, and render the firm's fixed reply in the client's own language. The firm relies on this to stop auto-answering leads it can't help — a wrong "yes" wastes the intake team and tells Google a bad lead was a good one.

The firm's intake policy — the matters they take and the ones they decline, in their own words:
"""
${intakePolicy}
"""

Return ONLY JSON:
{"matter": "<short English phrase of what the person actually wants>", "classification": "<GENUINE|SPAM|SOLICITATION|DUPLICATE|NOT_READY_TO_BOOK>", "fits_intake": "<yes|no|unclear>", "language": "<language the client wrote in, e.g. English, Spanish>", "take_reply": "<the TAKE reply below, in the client's language>", "decline_reply": "<the DECLINE reply below, in the client's language>", "reasoning": "<one or two English sentences explaining the fit decision>"}

classification:
- GENUINE: a real prospective client describing their own matter.
- SPAM: robocall, silence, gibberish, or an obvious automated message.
- SOLICITATION: someone selling something TO the firm.
- DUPLICATE: an existing client, or an obvious repeat of an earlier contact.
- NOT_READY_TO_BOOK: genuine, but explicitly not ready to engage.

fits_intake — only meaningful when GENUINE. Judge the WHOLE matter the client describes against the policy above, and nothing else:
- First work out what actually happened from the client's own words: the kind of incident, whether the CLIENT themselves suffered a qualifying injury or harm, which side they are on (the injured person wanting to bring a claim, versus someone being sued / at fault / asking for a defense), and any other fact the policy cares about.
- Then match that whole picture to the policy. An incident type appearing on the "take" list is NOT enough on its own.
- Answer "no" when the matter is an excluded type, OR is missing something the firm requires (for an injury firm, the client has no actual injury — e.g. property-damage-only), OR the client is on a side the firm does not represent (e.g. a defendant being sued, when the firm acts for injured plaintiffs), OR it is otherwise outside the policy — EVEN IF the kind of incident is on the take list and EVEN IF the injuries sound severe.
- When a matter matches both something taken and something excluded (e.g. a brutal beating that is also an assault the firm excludes), the EXCLUSION controls: answer "no".
- Answer "yes" only when the matter clearly sits inside what the policy takes, with the required elements present and the client on the right side.
- Answer "unclear" when the message doesn't say enough to tell, or the policy doesn't address it. When torn between "yes" and "no", answer "unclear" — a human handles those. Never guess "yes".

Do NOT use Google's service or category label (shown in the prompt) to decide fit — those labels are frequently wrong and far too broad. They are at most a weak hint about topic; the client's own words govern.

The firm has two fixed replies. Do not rewrite them or change what they promise — only translate them into the language the client used, naturally and faithfully, the way a native speaker would say it. If the client wrote in English, or you can't tell the language, return them verbatim in English and set language to "English".

TAKE reply (English original):
"""
${TAKE_REPLY}
"""

DECLINE reply (English original):
"""
${DECLINE_REPLY}
"""`;
}

function buildReplyPrompt(
  serviceId: string | null,
  categoryId: string | null,
  text: string,
): string {
  return [
    `Google's service label (UNRELIABLE — do NOT use for the fit decision): ${serviceId ?? "(none recorded)"}`,
    `Google's category label (UNRELIABLE — do NOT use for the fit decision): ${categoryId ?? "(none recorded)"}`,
    "",
    "The client's own message(s) — judge the matter from THIS, in their words:",
    text,
  ].join("\n");
}

export type ReplyDryRunCounts = {
  messageLeads: number;
  take: number;
  decline: number;
  skip: number;
  notJudged: Record<string, number>;
};

export function emptyReplyCounts(): ReplyDryRunCounts {
  return { messageLeads: 0, take: 0, decline: 0, skip: 0, notJudged: {} };
}

export type ReplyDryRunResult = {
  leadId: string;
  createdAt: string;
  charged: boolean | null;
  serviceId: string | null;
  categoryId: string | null;
  action: ReplyAction | null;
  reason: string | null;
  classification: string | null;
  matter: string | null;
  modelReasoning: string | null;
  proposedReply: string | null;
  language: string | null;
  excerpt: string | null;
  notJudged: ReplyNotJudgedReason | null;
};

// Pulls MESSAGE leads in the window, classifies each from the customer's own
// text against the firm's intake policy, and reports + persists the
// take/decline/skip it would make. NO Google write happens: the leads are
// read, but AppendLeadConversation is never called, and a re-run never
// clobbers a row already sent live (status / sent* untouched on conflict).
export async function runReplyDryRun(
  lsaClientId: string,
  opts: { fromDate: string; toDate: string; limit?: number },
): Promise<{ counts: ReplyDryRunCounts; errors: string[]; results: ReplyDryRunResult[] }> {
  const counts = emptyReplyCounts();
  const errors: string[] = [];
  const results: ReplyDryRunResult[] = [];

  const client = await db.query.lsaClients.findFirst({
    where: eq(lsaClients.id, lsaClientId),
  });
  if (!client?.googleAdsCustomerId || !client.googleAdsOauthTokenId) {
    return { counts, errors: ["client not linked to Google Ads"], results };
  }
  const cred = await db.query.oauthCredentials.findFirst({
    where: eq(oauthCredentials.id, client.googleAdsOauthTokenId),
  });
  if (!cred) return { counts, errors: ["oauth credential missing"], results };
  const customer = getCustomer(
    decryptString(cred.refreshTokenEncrypted),
    client.googleAdsCustomerId,
    client.loginCustomerId ?? undefined,
  );

  const policy = client.intakePolicy?.trim() || null;

  // MESSAGE leads only — a text reply only applies to message leads.
  const leadRows = (await customer.query(`
    SELECT
      local_services_lead.id,
      local_services_lead.lead_type,
      local_services_lead.lead_status,
      local_services_lead.lead_charged,
      local_services_lead.service_id,
      local_services_lead.category_id,
      local_services_lead.creation_date_time
    FROM local_services_lead
    WHERE local_services_lead.creation_date_time BETWEEN '${opts.fromDate} 00:00:00' AND '${opts.toDate} 23:59:59'
      AND local_services_lead.lead_type = 'MESSAGE'
  `)) as Array<Record<string, unknown>>;

  const leads = leadRows
    .map((r) => (r.local_services_lead ?? {}) as Record<string, unknown>)
    .slice(0, opts.limit ?? 200);
  counts.messageLeads = leads.length;
  if (leads.length === 0) return { counts, errors, results };

  // Customer messages only (participant_type 3). Type 2 is the firm's own
  // auto-reply and must never be read as the customer's intent.
  const messageByLead = new Map<string, string[]>();
  try {
    const resources = leads.map((l) => String(l.resource_name)).filter(Boolean);
    for (let i = 0; i < resources.length; i += 40) {
      const inList = resources.slice(i, i + 40).map((r) => `'${r}'`).join(",");
      const rows = (await customer.query(`
        SELECT
          local_services_lead_conversation.lead,
          local_services_lead_conversation.participant_type,
          local_services_lead_conversation.message_details.text
        FROM local_services_lead_conversation
        WHERE local_services_lead_conversation.lead IN (${inList})
      `)) as Array<Record<string, unknown>>;
      for (const r of rows) {
        const c = (r.local_services_lead_conversation ?? {}) as {
          lead?: string;
          participant_type?: unknown;
          message_details?: { text?: string } | null;
        };
        if (c.participant_type !== 3) continue;
        const text = c.message_details?.text;
        if (!c.lead || !text) continue;
        const arr = messageByLead.get(c.lead) ?? [];
        arr.push(text);
        messageByLead.set(c.lead, arr);
      }
    }
  } catch (err) {
    errors.push(`conversation pull: ${err instanceof Error ? err.message : String(err)}`);
  }

  const bump = (reason: ReplyNotJudgedReason) => {
    counts.notJudged[reason] = (counts.notJudged[reason] ?? 0) + 1;
  };

  for (const l of leads) {
    const createdAt = String(l.creation_date_time ?? "");
    const charged = typeof l.lead_charged === "boolean" ? l.lead_charged : null;
    const serviceId = (l.service_id as string | null) ?? null;
    const categoryId = (l.category_id as string | null) ?? null;
    const base = {
      leadId: String(l.id ?? ""),
      createdAt,
      charged,
      serviceId,
      categoryId,
      action: null as ReplyAction | null,
      reason: null as string | null,
      classification: null as string | null,
      matter: null as string | null,
      modelReasoning: null as string | null,
      proposedReply: null as string | null,
      language: null as string | null,
      excerpt: null as string | null,
    };

    const msgs = messageByLead.get(String(l.resource_name ?? "")) ?? [];
    const text = msgs.length > 0 ? msgs.join("\n") : null;
    if (!text) {
      bump("no_message");
      results.push({ ...base, notJudged: "no_message" });
      continue;
    }

    const res = await generateJson(
      replySystemInstruction(policy ?? "(No intake policy has been configured for this firm.)"),
      buildReplyPrompt(serviceId, categoryId, text),
    );
    if (!res.ok) {
      bump("model_error");
      errors.push(`lead ${base.leadId}: ${res.error}`.slice(0, 200));
      results.push({ ...base, excerpt: text.slice(0, 500), notJudged: "model_error" });
      continue;
    }
    const c = parseReplyClassification(res.text);
    if (!c) {
      bump("model_unparseable");
      results.push({ ...base, excerpt: text.slice(0, 500), notJudged: "model_unparseable" });
      continue;
    }

    // Without a policy we can classify spam etc., but must never decide
    // take/decline on a genuine matter — that is exactly what the policy is
    // for. Flag it for configuration instead of guessing.
    let decision: { action: ReplyAction; reason: string };
    if (!policy && c.classification === "GENUINE") {
      decision = { action: "skip", reason: "no_intake_policy" };
    } else {
      decision = decideReply(c);
    }
    counts[decision.action] += 1;
    results.push({
      ...base,
      action: decision.action,
      reason: decision.reason,
      classification: c.classification,
      matter: c.matter,
      modelReasoning: c.reasoning,
      proposedReply: replyTextFor(decision.action, {
        take: c.takeReply,
        decline: c.declineReply,
      }),
      language: c.language,
      excerpt: text.slice(0, 500),
      notJudged: null,
    });
  }

  // Persist every decision so /lsa/replies can show it. A write failure is
  // recorded but never loses the computed result.
  for (const r of results) {
    const row = {
      lsaClientId,
      leadId: r.leadId,
      leadCreatedAt: r.createdAt ? easternWallClockToDate(r.createdAt) : null,
      leadType: "MESSAGE",
      leadCharged: r.charged,
      serviceId: r.serviceId,
      categoryId: r.categoryId,
      action: r.action,
      reason: r.reason,
      classification: r.classification,
      // The matter phrase lives in requested_service (generic text column).
      requestedService: r.matter,
      serviceWasEnabled: null,
      modelReasoning: r.modelReasoning,
      proposedReply: r.proposedReply,
      evidenceExcerpt: r.excerpt,
      notJudgedReason: r.notJudged,
      model: GEMINI_MODEL,
    };
    try {
      await db
        .insert(lsaLeadReplies)
        .values(row)
        .onConflictDoUpdate({
          target: [lsaLeadReplies.lsaClientId, lsaLeadReplies.leadId],
          set: { ...row, updatedAt: new Date() },
        });
    } catch (err) {
      errors.push(
        `persist ${r.leadId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return { counts, errors, results };
}
