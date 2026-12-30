import { NextResponse } from "next/server";
import { firmMediaFilename } from "@/lib/portal/whatsapp";
import { downloadMedia, WhatsappApiError } from "@/lib/whatsapp";
import { portalJson, requirePortalApi } from "../../_guard";

export const runtime = "nodejs";
export const maxDuration = 30;
export const dynamic = "force-dynamic";

// Streams a message's photo / voice note / document from Meta — but only if the
// media id belongs to a message in one of this firm's conversations. That check
// is what stops the route being used to fetch arbitrary Graph objects with our
// token, or another firm's attachment. Meta keeps inbound media for a limited
// time, so old attachments eventually answer 404.
export async function GET(_req: Request, { params }: { params: Promise<{ mediaId: string }> }) {
  const gate = await requirePortalApi();
  if ("response" in gate) return gate.response;

  const { mediaId } = await params;
  const owned = await firmMediaFilename(gate.session.firmId, mediaId);
  if (!owned.ok) return portalJson({ error: "Not found." }, 404);

  try {
    const media = await downloadMedia(mediaId);
    const headers: Record<string, string> = {
      "content-type": media.mimeType,
      "cache-control": "private, max-age=3600",
    };
    if (media.size) headers["content-length"] = String(media.size);
    if (owned.filename) {
      headers["content-disposition"] = `inline; filename*=UTF-8''${encodeURIComponent(owned.filename)}`;
    }
    return new NextResponse(media.body, { status: 200, headers });
  } catch (err) {
    const status = err instanceof WhatsappApiError && err.status === 404 ? 404 : 502;
    return portalJson({ error: "Could not load the attachment." }, status);
  }
}
