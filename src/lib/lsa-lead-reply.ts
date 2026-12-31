// Dry run for automated LSA message replies. NOTHING in this file calls
// AppendLeadConversation — it records what it WOULD reply so the take/decline
// decision can be checked before any message is actually sent.
//
// This is the EASY half of lead rating. A MESSAGE lead already carries the
// customer's own text in its conversation, so there is no call to find, no
// transcript to wait on, and no time-matching — all the fragile machinery in
// lsa-lead-rating.ts exists only because a call has no text. Here the message
// IS the evidence.
//
// The decision is one read: does the person's intent line up with (a) what
// the account has switched on (the enabled-services snapshot) and (b) what
// the firm takes (leadQualificationDefinition, consulted only when the
// service can't be identified). From that:
//   - take    -> we can help; tell them we'll call ASAP.
//   - decline -> out of scope, or spam/solicitation; a plain "we can't help",
//                which also tells Google it was a bad lead instead of leaving
//                it to sit.
//   - skip    -> can't tell, existing client, or genuine-but-not-ready; left
//                for a human rather than auto-answered.
//
// The classifier (service + GENUINE/SPAM/… taxonomy) is shared with rating so
// the two can never drift: this file imports parseClassification and only adds
// the take/decline mapping on top.
import { eq } from "drizzle-orm";
import { db } from "./db/client";
import {
  lsaClients,
  lsaLeadReplies,
  lsaServiceSnapshots,
  oauthCredentials,
} from "./db/schema";
import { decryptString } from "./crypto";
import { getCustomer, pullLocalServiceCriteria } from "./google-ads";
import { generateJson, GEMINI_MODEL } from "./gemini";
import { easternWallClockToDate, todayIsoEastern } from "./date-utils";
import { parseClassification, type Classification } from "./lsa-lead-rating";

export type ReplyAction = "take" | "decline" | "skip";

export type ReplyNotJudgedReason =
  | "no_message"
  | "no_service_snapshot"
  | "model_error"
  | "model_unparseable";

// Generic, firm-neutral v1 copy. Per-firm name / phone / tone is a later
// refinement — these are deliberately safe to send to anyone.
export const TAKE_REPLY =
  "Thanks for reaching out — yes, this is something we can help with. " +
  "We'll call you as soon as possible. If it's easier, feel free to call us directly.";

export const DECLINE_REPLY =
  "Thanks for reaching out. Unfortunately this isn't a matter we're able to help " +
  "with, so we won't be able to assist you. We wish you the best of luck.";

export function replyTextFor(action: ReplyAction): string | null {
  if (action === "take") return TAKE_REPLY;
  if (action === "decline") return DECLINE_REPLY;
  return null; // skip -> no automatic reply
}

// The take/decline/skip rule, built on the same understanding rating produces.
// Mirrors decideRating's structure, but the OUTPUT is the opposite emphasis:
// rating deliberately ignores whether the firm takes the case, whereas a reply
// turns entirely on it.
export function decideReply(
  c: Classification,
  enabledServiceIds: string[],
): { action: ReplyAction; reason: string } {
  switch (c.classification) {
    case "SPAM":
      return { action: "decline", reason: "spam" };
    case "SOLICITATION":
      return { action: "decline", reason: "solicitation" };
    // An existing client or an obvious repeat: a canned take/decline is the
    // wrong answer, so hand it to a human.
    case "DUPLICATE":
      return { action: "skip", reason: "duplicate_or_existing_client" };
    // Genuine but explicitly not ready — firing "we can't help" would be
    // wrong and "we'll call you ASAP" presumptuous. Leave it.
    case "NOT_READY_TO_BOOK":
      return { action: "skip", reason: "genuine_not_ready" };
  }
  // GENUINE from here.
  const svc = c.requestedService.toUpperCase();
  if (svc === "UNKNOWN") {
    // Service can't be identified — the only place the firm's own definition
    // applies. If it clearly meets what they take, help; otherwise don't
    // guess, leave it for a human.
    return c.meetsClientDefinition
      ? { action: "take", reason: "genuine_meets_client_definition" }
      : { action: "skip", reason: "service_unclear" };
  }
  if (svc === "OTHER_NOT_LISTED") {
    return { action: "decline", reason: "service_not_offered" };
  }
  return enabledServiceIds.includes(c.requestedService)
    ? { action: "take", reason: "service_enabled" }
    : { action: "decline", reason: "service_not_enabled" };
}

function replySystemInstruction(
  enabledServiceIds: string[],
  qualificationDefinition: string | null,
): string {
  return `You read a Local Services Ads message from a prospective client to a law firm and report TWO things. You do NOT write the reply and you do NOT decide whether the firm takes the matter.

The firm had exactly these services switched on when this message arrived:
${enabledServiceIds.map((s) => `- ${s}`).join("\n")}

Return ONLY JSON:
{"requested_service": "<one id from the list above, or OTHER_NOT_LISTED, or UNKNOWN>", "classification": "<GENUINE|SPAM|SOLICITATION|DUPLICATE|NOT_READY_TO_BOOK>", "meets_client_definition": <true|false>, "used_label_as_hint": <true|false>, "reasoning": "<one or two sentences>"}

requested_service: which of the listed services the person was asking about. Use the id exactly as written above. Use OTHER_NOT_LISTED when they clearly want a legal matter that is not in the list. Use UNKNOWN when the message is too thin to tell.

"Lead service" is Google's own label for the lead. If the message names the service, use the message. If it doesn't, you may fall back on Google's label.

used_label_as_hint: true when you used Google's label because the message did not name the service; false when the message itself named it.

meets_client_definition: ${
    qualificationDefinition
      ? `true when the message meets this firm's own definition of a matter they take, false otherwise.\n\nThe firm's definition:\n"""\n${qualificationDefinition}\n"""\n\nJudge this independently of requested_service — it is consulted only when the service cannot be identified.`
      : "always false — this firm has no definition configured."
  }

classification:
- GENUINE: a real prospective client describing their own matter.
- SPAM: robocall, silence, gibberish, or an obvious automated message.
- SOLICITATION: someone selling something TO the firm.
- DUPLICATE: an existing client, or an obvious repeat of an earlier contact.
- NOT_READY_TO_BOOK: genuine, but explicitly not ready to engage.`;
}

function buildReplyPrompt(
  serviceId: string | null,
  categoryId: string | null,
  text: string,
): string {
  return [
    `Lead service: ${serviceId ?? "(none recorded)"}`,
    `Lead category: ${categoryId ?? "(none recorded)"}`,
    "",
    "Customer's own message(s):",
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
  requestedService: string | null;
  serviceWasEnabled: boolean | null;
  modelReasoning: string | null;
  // What WOULD be sent. Never actually sent from this module.
  proposedReply: string | null;
  excerpt: string | null;
  notJudged: ReplyNotJudgedReason | null;
};

// Pulls MESSAGE leads in the window, classifies each from the customer's own
// text, and reports the take/decline/skip it would make plus the reply it
// would send. Persists each decision to lsa_lead_replies (status "proposed")
// so /lsa/replies can show it — NO Google write happens: AppendLeadConversation
// is never called here. A re-run refreshes the decision but never clobbers a
// row that has since been sent live (status / sent* are left untouched on
// conflict).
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
  const refresh = decryptString(cred.refreshTokenEncrypted);
  const customer = getCustomer(
    refresh,
    client.googleAdsCustomerId,
    client.loginCustomerId ?? undefined,
  );

  // MESSAGE leads only — AppendLeadConversation (and a text reply) only apply
  // to message leads. Call leads are rating's problem, not this one.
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

  // Enabled services AS OF each lead's own date. campaign_criterion only ever
  // returns current state, so today's list says nothing about an older lead —
  // that is why the snapshot exists. Today's leads have no snapshot yet (the
  // daily sync writes yesterday's), so read today's list live. Unlike the
  // rating run, this grader does NOT persist that read: it stays read-only.
  const today = todayIsoEastern();
  let liveEnabled: string[] | null = null;
  try {
    const criteria = await pullLocalServiceCriteria(
      refresh,
      client.googleAdsCustomerId,
      client.loginCustomerId ?? undefined,
    );
    const enabledNow = criteria.filter((c) => c.status === "ENABLED" && !c.negative);
    if (enabledNow.length > 0) liveEnabled = enabledNow.map((c) => c.serviceId);
  } catch (err) {
    errors.push(`live criteria: ${err instanceof Error ? err.message : String(err)}`);
  }

  const snapshotByDate = new Map<string, string[]>();
  const snapRows = await db
    .select()
    .from(lsaServiceSnapshots)
    .where(eq(lsaServiceSnapshots.lsaClientId, lsaClientId));
  for (const r of snapRows) {
    if (!r.criteriaAvailable) continue;
    snapshotByDate.set(String(r.date), r.enabledServiceIds);
  }

  const bump = (reason: ReplyNotJudgedReason) => {
    counts.notJudged[reason] = (counts.notJudged[reason] ?? 0) + 1;
  };

  for (const l of leads) {
    const createdAt = String(l.creation_date_time ?? "");
    const leadDate = createdAt.slice(0, 10);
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
      requestedService: null as string | null,
      serviceWasEnabled: null as boolean | null,
      modelReasoning: null as string | null,
      proposedReply: null as string | null,
      excerpt: null as string | null,
    };

    const msgs = messageByLead.get(String(l.resource_name ?? "")) ?? [];
    const text = msgs.length > 0 ? msgs.join("\n") : null;
    if (!text) {
      bump("no_message");
      results.push({ ...base, notJudged: "no_message" });
      continue;
    }

    const enabled =
      leadDate === today
        ? (liveEnabled ?? snapshotByDate.get(leadDate))
        : snapshotByDate.get(leadDate);
    if (!enabled) {
      bump("no_service_snapshot");
      results.push({ ...base, excerpt: text.slice(0, 500), notJudged: "no_service_snapshot" });
      continue;
    }

    const res = await generateJson(
      replySystemInstruction(enabled, client.leadQualificationDefinition),
      buildReplyPrompt(serviceId, categoryId, text),
    );
    if (!res.ok) {
      bump("model_error");
      errors.push(`lead ${base.leadId}: ${res.error}`.slice(0, 200));
      results.push({ ...base, excerpt: text.slice(0, 500), notJudged: "model_error" });
      continue;
    }
    const c = parseClassification(res.text);
    if (!c) {
      bump("model_unparseable");
      results.push({ ...base, excerpt: text.slice(0, 500), notJudged: "model_unparseable" });
      continue;
    }

    const { action, reason } = decideReply(c, enabled);
    counts[action] += 1;
    const svc = c.requestedService.toUpperCase();
    const serviceWasEnabled =
      c.classification === "GENUINE" && svc !== "UNKNOWN" && svc !== "OTHER_NOT_LISTED"
        ? enabled.includes(c.requestedService)
        : null;
    results.push({
      ...base,
      action,
      reason,
      classification: c.classification,
      requestedService: c.requestedService,
      serviceWasEnabled,
      modelReasoning: c.reasoning,
      proposedReply: replyTextFor(action),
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
      requestedService: r.requestedService,
      serviceWasEnabled: r.serviceWasEnabled,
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
          // Refresh the decision; leave status / sent* alone so a re-run never
          // overwrites a reply that has already gone out live.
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
