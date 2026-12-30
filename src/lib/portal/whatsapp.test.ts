// The portal's WhatsApp data layer: tenancy scoping, the 24-hour reply-window
// refusals, and white-labelling. Uses the fake sql (no database) and a stubbed
// Graph client (no network).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/whatsapp", () => ({
  sendText: vi.fn(async () => ({ wamid: "wamid-test", waId: "15551230000" })),
}));

import { __setPortalSqlForTests } from "./client";
import { makeFakeSql, type FakeCall } from "./fake-sql";
import { PortalRowError } from "./guards";
import {
  firmMediaFilename,
  firmPortalSurfaces,
  firmWhatsappNumbers,
  getFirmThread,
  listFirmConversations,
  PortalReplyRefused,
  sendFirmReply,
} from "./whatsapp";
import { sendText } from "@/lib/whatsapp";
import type { SessionFirmId } from "./types";

const FIRM = "11111111-1111-4111-8111-111111111111" as SessionFirmId;
const OTHER = "22222222-2222-4222-8222-222222222222";
const CONV = "55555555-5555-4555-8555-555555555555";
const NOW = new Date("2026-10-15T15:00:00Z");
const RECENT = new Date("2026-10-15T14:00:00Z"); // 1h ago — window open
const STALE = new Date("2026-10-14T10:00:00Z"); // >24h ago — window closed

type Responder = (call: FakeCall) => unknown[];
let calls: FakeCall[] = [];
function useSql(respond: Responder) {
  const fake = makeFakeSql(respond);
  calls = fake.calls;
  __setPortalSqlForTests(fake.sql);
}

/** A within-window conversation row for loadFirmConversation, firm-owned by default. */
function convRow(over: Partial<Record<string, unknown>> = {}) {
  return {
    id: CONV,
    firm_id: FIRM,
    wa_id: "15551230000",
    username: null,
    profile_name: "Pat Client",
    last_inbound_at: RECENT,
    phone_number_id: "PNID",
    ...over,
  };
}

beforeEach(() => {
  vi.mocked(sendText).mockClear();
});
afterEach(() => {
  __setPortalSqlForTests(null);
  calls = [];
});

describe("firmPortalSurfaces", () => {
  it("reports which products the firm has", async () => {
    useSql(() => [{ firm_id: FIRM, has_leads: false, has_whatsapp: true }]);
    expect(await firmPortalSurfaces(FIRM)).toEqual({ hasLeads: false, hasWhatsapp: true });
    useSql(() => [{ firm_id: FIRM, has_leads: true, has_whatsapp: true }]);
    expect(await firmPortalSurfaces(FIRM)).toEqual({ hasLeads: true, hasWhatsapp: true });
  });

  it("treats a firm with no row as having nothing", async () => {
    useSql(() => []);
    expect(await firmPortalSurfaces(FIRM)).toEqual({ hasLeads: false, hasWhatsapp: false });
  });
});

describe("firmWhatsappNumbers", () => {
  it("returns the firm's own numbers with a wa.me-ready digit string", async () => {
    useSql(() => [
      { firm_id: FIRM, display_phone_number: "+1 555-123-0000", verified_name: "Ross Moore", label: "x" },
      { firm_id: FIRM, display_phone_number: null, verified_name: "Backup Line", label: "y" },
    ]);
    expect(await firmWhatsappNumbers(FIRM)).toEqual([
      { display: "+1 555-123-0000", e164: "15551230000" },
      { display: "Backup Line", e164: null },
    ]);
  });

  it("throws rather than return a number belonging to another firm", async () => {
    useSql(() => [{ firm_id: OTHER, display_phone_number: "+1 999", verified_name: null, label: null }]);
    await expect(firmWhatsappNumbers(FIRM)).rejects.toBeInstanceOf(PortalRowError);
  });
});

describe("listFirmConversations", () => {
  it("maps rows and surfaces the client's own unread count", async () => {
    useSql(() => [
      {
        id: CONV, firm_id: FIRM, profile_name: "Pat Client", username: null, wa_id: "15551230000",
        last_message_preview: "hello", last_message_at: RECENT, number_label: "Ross Moore Law",
        number_verified_name: "Ross Moore", number_display_phone_number: "+1 555-123-0000", is_ad: true,
        unread_count: 3,
      },
    ]);
    const list = await listFirmConversations(FIRM);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: CONV, name: "Pat Client", preview: "hello", unreadCount: 3, isAd: true });
    // The count comes off whatsapp_messages scoped to inbound, against the
    // portal's own read marker — never staff's unread_count column.
    expect(calls[0].text).toContain("portal_last_read_at");
    expect(calls[0].text).toContain("m.direction = 'in'");
    // Client-facing: the phone line, not EverConvert's internal label.
    expect(list[0].numberName).toBe("+1 555-123-0000");
  });

  it("throws rather than render a row whose firm is not the session's", async () => {
    useSql(() => [
      {
        id: CONV, firm_id: OTHER, profile_name: "X", username: null, wa_id: "1", last_message_preview: null,
        last_message_at: RECENT, number_label: null, number_verified_name: null,
        number_display_phone_number: null, is_ad: false, unread_count: 0,
      },
    ]);
    await expect(listFirmConversations(FIRM)).rejects.toBeInstanceOf(PortalRowError);
  });
});

describe("getFirmThread", () => {
  const threadResponder = (over?: Partial<Record<string, unknown>>): Responder => (call) => {
    const t = call.text;
    if (t.includes("from whatsapp_conversations c") && t.includes("last_inbound_at")) return [convRow(over)];
    if (t.includes("from whatsapp_messages m"))
      return [
        {
          id: "m1", firm_id: FIRM, direction: "out", type: "text", body: "our reply",
          media_id: null, media_filename: null, referral: null, status: "read", sent_at: RECENT,
        },
      ];
    return [];
  };

  it("returns null for a conversation that is not on one of the firm's numbers", async () => {
    useSql(() => []); // loadFirmConversation finds nothing
    expect(await getFirmThread(FIRM, CONV, NOW)).toBeNull();
  });

  it("white-labels outbound messages (no EC sender, no raw error)", async () => {
    useSql(threadResponder());
    const thread = await getFirmThread(FIRM, CONV, NOW);
    expect(thread).not.toBeNull();
    const out = thread!.messages[0];
    expect(out.direction).toBe("out");
    expect(out.sentByEmail).toBeNull();
    expect(out.errorMessage).toBeNull();
    // Window open ⇒ repliable, no disabled reason.
    expect(thread!.disabledReason).toBeNull();
  });

  it("disables replying with a reason when the 24h window has closed", async () => {
    useSql(threadResponder({ last_inbound_at: STALE }));
    const thread = await getFirmThread(FIRM, CONV, NOW);
    expect(thread!.disabledReason).toMatch(/24-hour reply window/i);
  });

  it("marks the conversation read for the client only when asked, firm-scoped", async () => {
    useSql(threadResponder());
    await getFirmThread(FIRM, CONV, NOW, true);
    const update = calls.find((c) => c.text.includes("set portal_last_read_at"));
    expect(update).toBeDefined();
    // The write re-checks firm ownership itself (defence in depth) and touches
    // only the portal's marker, never staff's unread_count.
    expect(update!.text).toContain("n.firm_id =");
    expect(update!.text).not.toContain("unread_count");
  });

  it("does not write a read marker on a plain fetch (the list's hover prefetch)", async () => {
    useSql(threadResponder());
    await getFirmThread(FIRM, CONV, NOW);
    expect(calls.some((c) => c.text.includes("set portal_last_read_at"))).toBe(false);
  });
});

describe("sendFirmReply", () => {
  const sendResponder: Responder = (call) => {
    const t = call.text;
    if (t.includes("from whatsapp_conversations c") && t.includes("last_inbound_at")) return [convRow()];
    if (t.includes("insert into whatsapp_messages")) return [{ id: "msg2", firm_id: FIRM, sent_at: NOW }];
    return [];
  };

  it("sends within the window and returns a white-labelled message", async () => {
    useSql(sendResponder);
    const msg = await sendFirmReply(FIRM, CONV, "hello there", "rep@everconvert.com", NOW);
    expect(vi.mocked(sendText)).toHaveBeenCalledWith("PNID", "15551230000", "hello there");
    expect(msg).toMatchObject({ direction: "out", body: "hello there", status: "sent", sentByEmail: null });
  });

  it("refuses — and never calls Graph — when the conversation is not the firm's", async () => {
    useSql(() => []); // loadFirmConversation finds nothing
    await expect(sendFirmReply(FIRM, CONV, "hi", null, NOW)).rejects.toBeInstanceOf(PortalReplyRefused);
    expect(vi.mocked(sendText)).not.toHaveBeenCalled();
  });

  it("refuses — and never calls Graph — when the window is closed", async () => {
    useSql((call) =>
      call.text.includes("last_inbound_at") ? [convRow({ last_inbound_at: STALE })] : [],
    );
    await expect(sendFirmReply(FIRM, CONV, "hi", null, NOW)).rejects.toThrow(/24-hour reply window/i);
    expect(vi.mocked(sendText)).not.toHaveBeenCalled();
  });

  it("refuses an empty message before anything leaves", async () => {
    useSql(sendResponder);
    await expect(sendFirmReply(FIRM, CONV, "   ", null, NOW)).rejects.toBeInstanceOf(PortalReplyRefused);
    expect(vi.mocked(sendText)).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0); // not even the conversation lookup ran
  });
});

describe("firmMediaFilename", () => {
  it("resolves a filename only for media the firm owns", async () => {
    useSql(() => [{ firm_id: FIRM, media_filename: "contract.pdf" }]);
    expect(await firmMediaFilename(FIRM, "MID")).toEqual({ ok: true, filename: "contract.pdf" });
  });

  it("returns not-ok for a media id the firm does not own", async () => {
    useSql(() => []);
    expect(await firmMediaFilename(FIRM, "MID")).toEqual({ ok: false });
  });
});
