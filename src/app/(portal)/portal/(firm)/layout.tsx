import { firmPortalSurfaces } from "@/lib/portal/whatsapp";
import { PortalHeader } from "../../_components/portal-header";
import { PortalNav } from "../../_components/portal-nav";
import { PortalUserMenu } from "../../_components/user-menu";
import { requirePortalPage } from "../../_lib/session";

export const dynamic = "force-dynamic";

/**
 * The signed-in frame: the firm's name on the left, the user menu (email,
 * theme, sign out) on the right. A tab bar appears only for a firm set up for
 * both products; a single-product firm (leads-only, or WhatsApp-only) sees no
 * tabs, just its one page.
 */
export default async function PortalFirmLayout({ children }: { children: React.ReactNode }) {
  const session = await requirePortalPage();
  const { hasLeads, hasWhatsapp } = await firmPortalSurfaces(session.firmId);
  return (
    <div className="min-h-full">
      <PortalHeader>
        <div className="mx-auto flex max-w-6xl flex-col px-4 sm:px-6">
          <div className="flex h-16 items-center justify-between gap-4">
            <p className="min-w-0 truncate font-display text-lg font-bold tracking-tight">{session.firmName}</p>
            <PortalUserMenu email={session.email} />
          </div>
          {hasLeads && hasWhatsapp && <PortalNav showLeads={hasLeads} showWhatsapp={hasWhatsapp} />}
        </div>
      </PortalHeader>
      <main className="mx-auto max-w-6xl px-4 pb-10 pt-8 sm:px-6 sm:pb-12 sm:pt-14">{children}</main>
    </div>
  );
}
