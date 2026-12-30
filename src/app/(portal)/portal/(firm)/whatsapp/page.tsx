import type { Metadata } from "next";
import { MessageCircle } from "lucide-react";
import {
  firmPortalSurfaces,
  firmWhatsappNumbers,
  getFirmThread,
  listFirmConversations,
} from "@/lib/portal/whatsapp";
import { FirmWhatsappNumbers } from "../../../_components/firm-whatsapp-numbers";
import { PortalWhatsappInbox } from "../../../_components/whatsapp-inbox";
import { requirePortalPage } from "../../../_lib/session";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "WhatsApp" };

const UUID = /^[0-9a-f-]{36}$/i;

/**
 * The firm's WhatsApp conversations. Every row here is on a number mapped to
 * this firm (whatsapp_numbers.firm_id) — the data layer scopes and re-checks
 * that on every query. Only fields of ConversationItem / ThreadData reach the
 * browser; the thread is white-labelled (no EverConvert sender, no raw Graph
 * error) by getFirmThread itself.
 */
export default async function PortalWhatsappPage({
  searchParams,
}: {
  searchParams: Promise<{ c?: string }>;
}) {
  const session = await requirePortalPage();

  // A firm with no mapped number should never reach a tab (the layout hides
  // it), but a typed URL still lands here — answer calmly, not with an error.
  if (!(await firmPortalSurfaces(session.firmId)).hasWhatsapp) {
    return (
      <div className="flex flex-col items-center rounded-xl border border-dashed bg-card px-6 py-14 text-center">
        <span className="flex h-12 w-12 items-center justify-center rounded-full bg-muted">
          <MessageCircle aria-hidden className="h-6 w-6 text-muted-foreground" />
        </span>
        <p className="mt-4 font-display text-lg font-semibold">WhatsApp isn&apos;t set up for your account</p>
        <p className="mt-1 max-w-sm text-sm text-muted-foreground">
          If you expected to see WhatsApp messages here, let your EverConvert contact know.
        </p>
      </div>
    );
  }

  const { c } = await searchParams;
  const selectedId = c && UUID.test(c) ? c : null;
  const now = new Date();

  const [numbers, conversations, initialThread] = await Promise.all([
    firmWhatsappNumbers(session.firmId),
    listFirmConversations(session.firmId),
    selectedId ? getFirmThread(session.firmId, selectedId, now) : Promise.resolve(null),
  ]);

  return (
    <div className="space-y-6 sm:space-y-8">
      <div>
        <h1 className="font-display text-2xl font-bold tracking-tight sm:text-3xl">WhatsApp</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Messages with people who contacted your firm on WhatsApp.
        </p>
      </div>

      <FirmWhatsappNumbers numbers={numbers} />

      {conversations.length === 0 ? (
        <div className="flex flex-col items-center rounded-xl border border-dashed bg-card px-6 py-14 text-center">
          <span className="flex h-12 w-12 items-center justify-center rounded-full bg-muted">
            <MessageCircle aria-hidden className="h-6 w-6 text-muted-foreground" />
          </span>
          <p className="mt-4 font-display text-lg font-semibold">No messages yet</p>
          <p className="mt-1 max-w-sm text-sm text-muted-foreground">
            People who message your WhatsApp number will show up here.
          </p>
        </div>
      ) : (
        <PortalWhatsappInbox
          conversations={conversations}
          initialThread={initialThread}
          nowIso={now.toISOString()}
        />
      )}
    </div>
  );
}
