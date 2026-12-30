"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { cn } from "@/lib/utils";

// The firm's top-level tabs — only the products it is set up for. A tab bar is
// shown only when there is more than one; a single-product firm (leads-only, or
// WhatsApp-only) sees no tabs at all, just its one page.
export function PortalNav({ showLeads, showWhatsapp }: { showLeads: boolean; showWhatsapp: boolean }) {
  const pathname = usePathname();
  const tabs = [
    showLeads ? { href: "/portal", label: "Leads", exact: true } : null,
    showWhatsapp ? { href: "/portal/whatsapp", label: "WhatsApp", exact: false } : null,
  ].filter((t): t is { href: string; label: string; exact: boolean } => t !== null);
  if (tabs.length < 2) return null;

  return (
    <nav aria-label="Sections" className="-mb-px flex gap-1">
      {tabs.map((t) => {
        const active = t.exact ? pathname === t.href : pathname.startsWith(t.href);
        return (
          <Link
            key={t.href}
            href={t.href}
            aria-current={active ? "page" : undefined}
            className={cn(
              "border-b-2 px-3 py-2.5 text-sm font-semibold transition-colors",
              active
                ? "border-[var(--portal-green-solid)] text-[var(--portal-green-text)]"
                : "border-transparent text-muted-foreground hover:text-foreground",
            )}
          >
            {t.label}
          </Link>
        );
      })}
    </nav>
  );
}
