import { z } from "zod";
import { PORTAL_WA_BODY_MAX, PortalReplyRefused, sendFirmReply } from "@/lib/portal/whatsapp";
import { portalJson, requirePortalApi } from "../_guard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Exactly { conversationId, body }. .strict() refuses every other key — a firm
// id, a sender — so the firm and the author only ever come from the session.
const SendBody = z
  .object({
    conversationId: z.string().uuid(),
    body: z.string(),
  })
  .strict();

const MAX_REQUEST_CHARS = PORTAL_WA_BODY_MAX * 4 + 1_000;

export async function POST(req: Request) {
  const gate = await requirePortalApi();
  if ("response" in gate) return gate.response;

  if (!(req.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) {
    return portalJson({ error: "Send the reply as JSON: { conversationId, body }." }, 400);
  }
  const raw = await req.text();
  if (raw.length > MAX_REQUEST_CHARS) {
    return portalJson({ error: `A message can be at most ${PORTAL_WA_BODY_MAX} characters.` }, 400);
  }
  let parsed: z.infer<typeof SendBody>;
  try {
    parsed = SendBody.parse(JSON.parse(raw));
  } catch {
    return portalJson({ error: "Send the reply as JSON: { conversationId, body }." }, 400);
  }

  try {
    const message = await sendFirmReply(
      gate.session.firmId,
      parsed.conversationId,
      parsed.body,
      gate.session.email,
    );
    return portalJson({ message }, 201);
  } catch (err) {
    // A refusal carries a client-safe message (window closed, no phone, not
    // found); anything else is logged without the message text.
    if (err instanceof PortalReplyRefused) {
      return portalJson({ error: err.message }, 400);
    }
    console.error(`[portal whatsapp] send failed: ${err instanceof Error ? err.name : "unknown"}`);
    return portalJson({ error: "Could not send the message. Please try again." }, 502);
  }
}
