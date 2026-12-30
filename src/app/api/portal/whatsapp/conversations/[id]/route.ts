import { getFirmThread } from "@/lib/portal/whatsapp";
import { portalJson, requirePortalApi } from "../../_guard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// One conversation's thread, firm-scoped. getFirmThread returns null for a
// conversation that isn't on one of this firm's numbers — the same 404 as one
// that doesn't exist, so it never reveals another firm's chats.
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const gate = await requirePortalApi();
  if ("response" in gate) return gate.response;

  const { id } = await params;
  try {
    const thread = await getFirmThread(gate.session.firmId, id);
    if (!thread) return portalJson({ error: "Conversation not found." }, 404);
    return portalJson({ thread }, 200);
  } catch (err) {
    console.error(`[portal whatsapp] thread failed: ${err instanceof Error ? err.name : "unknown"}`);
    return portalJson({ error: "Could not load the conversation. Please try again." }, 500);
  }
}
