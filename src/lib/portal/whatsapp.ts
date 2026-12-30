// The portal's WhatsApp data path. Same rules as db.ts: every function takes
// the session's firm id first (a SessionFirmId, which only
// requirePortalSession() produces), reaches the database ONLY through
// portalQuery (one query at a time, 15s limit, rows keyed by column name), and
// re-checks every row for firm ownership with assertFirmRows before anything
// is returned.
//
// The tenancy boundary is a single column: whatsapp_numbers.firm_id. A
// conversation belongs to a firm iff its number does. Every query here joins
// through that column and selects it as firm_id so the row guard can confirm
// it equals the session's firm — the SQL and the guard must agree or this
// throws instead of rendering another firm's chats.
//
// This file deliberately does NOT import whatsapp-inbox.ts: that module uses
// the shared Drizzle client, which the portal isolation test forbids. The
// pure helpers it reuses (whatsapp.ts, whatsapp-webhook.ts, whatsapp-display.ts)
// have no database access and are safe to import.

import { portalQuery } from "./client";
import { assertFirmRows, PortalRowError } from "./guards";
import type { SessionFirmId } from "./types";
import { sendText } from "@/lib/whatsapp";
import { canReplyFreeform, previewText, serviceWindowClosesAt } from "@/lib/whatsapp-webhook";
import {
  contactName,
  fmtDateTime,
  type ConversationItem,
  type ThreadData,
  type ThreadMessage,
} from "@/lib/whatsapp-display";

export const PORTAL_WA_CONVERSATION_LIMIT = 200;
export const PORTAL_WA_MESSAGE_LIMIT = 300;
export const PORTAL_WA_BODY_MAX = 4096; // WhatsApp's own text body limit.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Which product surfaces this firm has, so the portal shows only what it is set
 * up for: a WhatsApp-only firm gets WhatsApp and no Leads tab, a leads-only
 * firm is unchanged, a firm with both gets a tab bar. hasLeads is "is a leads
 * client" = has at least one lead-routing rule (a tag or a CallRail company),
 * which is the only way a firm ever receives a lead.
 */
export type FirmSurfaces = { hasLeads: boolean; hasWhatsapp: boolean };

export async function firmPortalSurfaces(firmId: SessionFirmId): Promise<FirmSurfaces> {
  const label = "firmPortalSurfaces";
  const rows = await portalQuery(label, (sql) => sql`
    select
      f.id::text as firm_id,
      (exists (select 1 from lead_firm_tags t where t.firm_id = f.id)
        or exists (select 1 from lead_firm_callrail_companies c where c.firm_id = f.id)) as has_leads,
      exists (select 1 from whatsapp_numbers n where n.firm_id = f.id and n.is_active = true) as has_whatsapp
    from lead_firms f
    where f.id = ${firmId}::uuid
  `);
  assertFirmRows(label, rows, firmId, { has_leads: "boolean", has_whatsapp: "boolean" });
  if (rows.length === 0) return { hasLeads: false, hasWhatsapp: false };
  return { hasLeads: rows[0].has_leads as boolean, hasWhatsapp: rows[0].has_whatsapp as boolean };
}

/** The firm's own active WhatsApp number(s), for showing "your number" in the portal. */
export type FirmNumber = {
  /** The number as Meta formats it ("+1 555-123-0000"), or a name fallback. */
  display: string;
  /** Digits only, for a wa.me share link — null when there's no real number. */
  e164: string | null;
};

export async function firmWhatsappNumbers(firmId: SessionFirmId): Promise<FirmNumber[]> {
  const label = "firmWhatsappNumbers";
  const rows = await portalQuery(label, (sql) => sql`
    select n.firm_id::text as firm_id, n.display_phone_number, n.verified_name, n.label
    from whatsapp_numbers n
    where n.firm_id = ${firmId}::uuid and n.is_active = true
    order by n.display_phone_number
  `);
  assertFirmRows(label, rows, firmId, {
    display_phone_number: "string?",
    verified_name: "string?",
    label: "string?",
  });
  return rows.map((r) => {
    const phone = (r.display_phone_number as string | null) ?? null;
    const display = phone ?? (r.verified_name as string | null) ?? (r.label as string | null) ?? "Your number";
    const digits = (phone ?? "").replace(/\D/g, "");
    return { display, e164: digits.length >= 8 ? digits : null };
  });
}

/**
 * The firm's conversations, newest first, each with the CLIENT's own unread
 * count. That count is the number of inbound messages sent since the client
 * last opened the conversation (portal_last_read_at) — deliberately NOT the
 * staff-scoped unread_count column, which the internal inbox resets when staff
 * read or reply and so would be a misleading signal here. A conversation the
 * client has never opened (portal_last_read_at null) counts every inbound as new.
 */
export async function listFirmConversations(firmId: SessionFirmId): Promise<ConversationItem[]> {
  const label = "listFirmConversations";
  const rows = await portalQuery(label, (sql) => sql`
    select
      c.id::text                                   as id,
      n.firm_id::text                              as firm_id,
      c.profile_name                               as profile_name,
      c.username                                   as username,
      c.wa_id                                      as wa_id,
      c.last_message_preview                       as last_message_preview,
      c.last_message_at                            as last_message_at,
      n.label                                      as number_label,
      n.verified_name                              as number_verified_name,
      n.display_phone_number                       as number_display_phone_number,
      (c.last_referral is not null)                as is_ad,
      coalesce((
        select count(*)::int from whatsapp_messages m
        where m.conversation_id = c.id
          and m.direction = 'in'
          and (c.portal_last_read_at is null or m.sent_at > c.portal_last_read_at)
      ), 0)                                        as unread_count
    from whatsapp_conversations c
    join whatsapp_numbers n on n.id = c.number_id
    where n.firm_id = ${firmId}::uuid and n.is_active = true
    order by c.last_message_at desc nulls last, c.id
    limit ${PORTAL_WA_CONVERSATION_LIMIT}
  `);
  assertFirmRows(label, rows, firmId, {
    id: "string",
    profile_name: "string?",
    username: "string?",
    wa_id: "string?",
    last_message_preview: "string?",
    last_message_at: "date?",
    number_label: "string?",
    number_verified_name: "string?",
    number_display_phone_number: "string?",
    is_ad: "boolean",
    unread_count: "number",
  });
  return rows.map((r): ConversationItem => ({
    id: r.id as string,
    name: contactName({
      profileName: (r.profile_name as string | null) ?? null,
      username: (r.username as string | null) ?? null,
      waId: (r.wa_id as string | null) ?? null,
    }),
    preview: (r.last_message_preview as string | null) ?? null,
    lastMessageAt: (r.last_message_at as Date | null)?.toISOString() ?? null,
    unreadCount: (r.unread_count as number) ?? 0,
    // Client-facing: the firm's own phone line, not EverConvert's internal
    // label (which is usually just the firm's name and so redundant here).
    numberName:
      (r.number_display_phone_number as string | null) ??
      (r.number_verified_name as string | null) ??
      (r.number_label as string | null) ??
      "Your number",
    isAd: r.is_ad as boolean,
  }));
}

/** The conversation header + identity, firm-scoped. Internal, shared by the read and reply paths. */
type FirmConversation = {
  id: string;
  waId: string | null;
  username: string | null;
  profileName: string | null;
  lastInboundAt: Date | null;
  phoneNumberId: string;
};

async function loadFirmConversation(
  firmId: SessionFirmId,
  conversationId: string,
): Promise<FirmConversation | null> {
  if (typeof conversationId !== "string" || !UUID.test(conversationId)) return null;
  const label = "loadFirmConversation";
  const rows = await portalQuery(label, (sql) => sql`
    select
      c.id::text              as id,
      n.firm_id::text         as firm_id,
      c.wa_id                 as wa_id,
      c.username              as username,
      c.profile_name          as profile_name,
      c.last_inbound_at       as last_inbound_at,
      n.phone_number_id       as phone_number_id
    from whatsapp_conversations c
    join whatsapp_numbers n on n.id = c.number_id
    where c.id = ${conversationId}::uuid
      and n.firm_id = ${firmId}::uuid
      and n.is_active = true
    limit 1
  `);
  assertFirmRows(label, rows, firmId, {
    id: "string",
    wa_id: "string?",
    username: "string?",
    profile_name: "string?",
    last_inbound_at: "date?",
    phone_number_id: "string",
  });
  if (rows.length === 0) return null;
  const r = rows[0];
  return {
    id: r.id as string,
    waId: (r.wa_id as string | null) ?? null,
    username: (r.username as string | null) ?? null,
    profileName: (r.profile_name as string | null) ?? null,
    lastInboundAt: (r.last_inbound_at as Date | null) ?? null,
    phoneNumberId: r.phone_number_id as string,
  };
}

/** The client-facing reason a conversation can't be replied to, or null. */
function disabledReasonFor(convo: FirmConversation, now: Date): string | null {
  if (!canReplyFreeform(convo.lastInboundAt, now)) {
    const closes = convo.lastInboundAt ? serviceWindowClosesAt(convo.lastInboundAt) : null;
    return closes
      ? `WhatsApp's 24-hour reply window closed ${fmtDateTime(closes)}. You can reply again once the customer sends a new message.`
      : "This customer hasn't messaged you yet, so WhatsApp doesn't allow a reply here until they do.";
  }
  if (!convo.waId) {
    return "This contact uses a WhatsApp username with no phone number on file, so it can't be replied to from here yet.";
  }
  return null;
}

/**
 * One conversation for the portal: header, reply-window state and the latest
 * messages, oldest first. WHITE-LABELLED — sentByEmail is always null and the
 * raw Graph errorMessage is never exposed, so the client never sees which
 * EverConvert person replied or Meta's internal error text.
 */
export async function getFirmThread(
  firmId: SessionFirmId,
  conversationId: string,
  now: Date = new Date(),
  markRead = false,
): Promise<ThreadData | null> {
  const convo = await loadFirmConversation(firmId, conversationId);
  if (!convo) return null;

  // Mark the conversation read for the CLIENT (portal_last_read_at), only when
  // the thread is actually opened — never on the list's hover/focus prefetch,
  // which also calls this path. Firm-scoped in the WHERE as well (the load above
  // already proved ownership), and only written when there is in fact something
  // newer than the last read, so an open thread's 10s poll doesn't write every
  // tick. This touches only the portal's own marker, never staff's unread_count.
  if (markRead) {
    await portalQuery("markFirmThreadRead", (sql) => sql`
      update whatsapp_conversations c
      set portal_last_read_at = ${now}
      from whatsapp_numbers n
      where c.id = ${conversationId}::uuid
        and n.id = c.number_id
        and n.firm_id = ${firmId}::uuid
        and n.is_active = true
        and c.last_inbound_at is not null
        and (c.portal_last_read_at is null or c.last_inbound_at > c.portal_last_read_at)
    `);
  }

  const label = "getFirmThread";
  const rows = await portalQuery(label, (sql) => sql`
    select
      m.id::text              as id,
      n.firm_id::text         as firm_id,
      m.direction             as direction,
      m.type                  as type,
      m.body                  as body,
      m.media_id              as media_id,
      m.media_filename        as media_filename,
      m.referral              as referral,
      m.status                as status,
      m.sent_at               as sent_at
    from whatsapp_messages m
    join whatsapp_conversations c on c.id = m.conversation_id
    join whatsapp_numbers n on n.id = c.number_id
    where m.conversation_id = ${conversationId}::uuid
      and n.firm_id = ${firmId}::uuid
    order by m.sent_at desc, m.id desc
    limit ${PORTAL_WA_MESSAGE_LIMIT}
  `);
  assertFirmRows(label, rows, firmId, {
    id: "string",
    direction: "string",
    type: "string",
    body: "string?",
    media_id: "string?",
    media_filename: "string?",
    status: "string",
    sent_at: "date",
  });

  const messages = rows
    .map((r): ThreadMessage => ({
      id: r.id as string,
      direction: r.direction === "out" ? "out" : "in",
      type: r.type as string,
      body: (r.body as string | null) ?? null,
      mediaId: (r.media_id as string | null) ?? null,
      mediaFilename: (r.media_filename as string | null) ?? null,
      referral: (r.referral as ThreadMessage["referral"]) ?? null,
      status: r.status as string,
      // Never exposed to the client.
      errorMessage: null,
      sentByEmail: null,
      sentAt: (r.sent_at as Date).toISOString(),
    }))
    .reverse(); // oldest first for display

  const closes = serviceWindowClosesAt(convo.lastInboundAt);
  return {
    id: convo.id,
    name: contactName(convo),
    startedAt: (messages[0]?.sentAt ?? now.toISOString()),
    subtitle: [convo.waId ? `+${convo.waId}` : null, convo.username ? `@${convo.username}` : null]
      .filter(Boolean)
      .join(" · "),
    unreadCount: 0,
    windowClosesAt: closes && closes > now ? closes.toISOString() : null,
    disabledReason: disabledReasonFor(convo, now),
    messages,
  };
}

export class PortalReplyRefused extends Error {}

/**
 * Sends a reply from the portal, firm-scoped. The outbound goes out on the
 * firm's own WhatsApp number (so to the customer it is identical to a reply
 * sent by intake). sent_by_email is stored as the client user's email, so the
 * internal inbox can tell a client-sent message apart — it is never shown back
 * to the client. unread_count is deliberately NOT reset: that is the internal
 * inbox's own signal and a client reply must not clear it for staff.
 */
export async function sendFirmReply(
  firmId: SessionFirmId,
  conversationId: string,
  body: string,
  clientEmail: string | null,
  now: Date = new Date(),
): Promise<ThreadMessage> {
  if (typeof body !== "string") throw new PortalReplyRefused("Enter a message to send.");
  const text = body.trim();
  if (text.length === 0) throw new PortalReplyRefused("Enter a message to send.");
  if (text.length > PORTAL_WA_BODY_MAX) {
    throw new PortalReplyRefused(`A WhatsApp message can be at most ${PORTAL_WA_BODY_MAX} characters.`);
  }

  const convo = await loadFirmConversation(firmId, conversationId);
  // A conversation at another firm, or none, is the same "not found": the
  // answer never reveals whether the id exists elsewhere.
  if (!convo) throw new PortalReplyRefused("Conversation not found.");
  const reason = disabledReasonFor(convo, now);
  if (reason) throw new PortalReplyRefused(reason);
  if (!convo.waId) throw new PortalReplyRefused("This contact has no phone number on file.");

  // Only now does anything leave the building. sendText throws on a Graph
  // failure, so nothing is written unless Meta accepted the message.
  const result = await sendText(convo.phoneNumberId, convo.waId, text);

  const label = "sendFirmReply";
  const preview = previewText("text", text);
  const rows = await portalQuery(label, (sql) => sql`
    with inserted as (
      insert into whatsapp_messages
        (conversation_id, wamid, direction, type, body, status, sent_by_email, sent_at)
      values
        (${conversationId}::uuid, ${result.wamid}, 'out', 'text', ${text}, 'sent', ${clientEmail}, ${now.toISOString()}::timestamptz)
      on conflict (wamid) do nothing
      returning id, conversation_id, sent_at
    ), bump as (
      update whatsapp_conversations
        set last_message_at = ${now.toISOString()}::timestamptz,
            last_message_preview = ${preview},
            updated_at = ${now.toISOString()}::timestamptz
      where id = ${conversationId}::uuid
      returning 1
    )
    select
      i.id::text            as id,
      n.firm_id::text       as firm_id,
      i.sent_at             as sent_at
    from inserted i
    join whatsapp_conversations c on c.id = i.conversation_id
    join whatsapp_numbers n on n.id = c.number_id
  `);
  // One row on a fresh insert; zero only if Meta's status webhook raced the
  // insert in (same wamid) — the message is on WhatsApp either way.
  assertFirmRows(label, rows, firmId, { id: "string", sent_at: "date" });

  const sentAt = (rows[0]?.sent_at as Date | undefined)?.toISOString() ?? now.toISOString();
  return {
    id: (rows[0]?.id as string | undefined) ?? result.wamid,
    direction: "out",
    type: "text",
    body: text,
    mediaId: null,
    mediaFilename: null,
    referral: null,
    status: "sent",
    errorMessage: null,
    sentByEmail: null,
    sentAt,
  };
}

/**
 * The filename for a media id IF it belongs to a message in one of this firm's
 * conversations. Returns null for any media id the firm doesn't own, so the
 * media route can't be used to fetch arbitrary Graph objects with our token.
 */
export async function firmMediaFilename(
  firmId: SessionFirmId,
  mediaId: string,
): Promise<{ ok: true; filename: string | null } | { ok: false }> {
  if (typeof mediaId !== "string" || mediaId.length === 0 || mediaId.length > 256) return { ok: false };
  const label = "firmMediaFilename";
  const rows = await portalQuery(label, (sql) => sql`
    select n.firm_id::text as firm_id, m.media_filename as media_filename
    from whatsapp_messages m
    join whatsapp_conversations c on c.id = m.conversation_id
    join whatsapp_numbers n on n.id = c.number_id
    where m.media_id = ${mediaId} and n.firm_id = ${firmId}::uuid
    limit 1
  `);
  assertFirmRows(label, rows, firmId, { media_filename: "string?" });
  if (rows.length === 0) return { ok: false };
  if (rows[0].firm_id !== firmId) {
    throw new PortalRowError(label, 0, "firm_id", "does not match the session");
  }
  return { ok: true, filename: (rows[0].media_filename as string | null) ?? null };
}
