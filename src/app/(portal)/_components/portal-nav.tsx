"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { cn } from "@/lib/utils";

// The firm's top-level tabs. Only shown when the firm has more than one
// product surface (today: Leads always, WhatsApp when a number is mapped). A
// firm with leads only never sees a tab bar — the page is unchanged for them.
const TABS = [
  { href: "/portal", label: "Leads" },
  { href: "/portal/whatsapp", label: "WhatsApp" },
] as const;

export function PortalNav({ showWhatsapp }: { showWhatsapp: boolean }) {
  const pathname = usePathname();
  const tabs = TABS.filter((t) => t.href === "/portal" || showWhatsapp);
  if (tabs.length < 2) return null;

  return (
    <nav aria-label="Sections" className="-mb-px flex gap-1">
      {tabs.map((t) => {
        const active = t.href === "/portal" ? pathname === "/portal" : pathname.startsWith(t.href);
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
