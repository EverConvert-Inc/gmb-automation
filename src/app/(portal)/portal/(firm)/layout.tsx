import { firmHasWhatsapp } from "@/lib/portal/whatsapp";
import { PortalHeader } from "../../_components/portal-header";
import { PortalNav } from "../../_components/portal-nav";
import { PortalUserMenu } from "../../_components/user-menu";
import { requirePortalPage } from "../../_lib/session";

export const dynamic = "force-dynamic";

/**
 * The signed-in frame: the firm's name on the left, the user menu (email,
 * theme, sign out) on the right. A tab bar appears only for a firm that has a
 * WhatsApp number mapped to it — a leads-only firm sees the frame unchanged.
 */
export default async function PortalFirmLayout({ children }: { children: React.ReactNode }) {
  const session = await requirePortalPage();
  const showWhatsapp = await firmHasWhatsapp(session.firmId);
  return (
    <div className="min-h-full">
      <PortalHeader>
        <div className="mx-auto flex max-w-6xl flex-col px-4 sm:px-6">
          <div className="flex h-16 items-center justify-between gap-4">
            <p className="min-w-0 truncate font-display text-lg font-bold tracking-tight">{session.firmName}</p>
            <PortalUserMenu email={session.email} />
          </div>
          {showWhatsapp && <PortalNav showWhatsapp={showWhatsapp} />}
        </div>
      </PortalHeader>
      <main className="mx-auto max-w-6xl px-4 pb-10 pt-8 sm:px-6 sm:pb-12 sm:pt-14">{children}</main>
    </div>
  );
}
