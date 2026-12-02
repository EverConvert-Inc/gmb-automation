"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { Select } from "@/components/ui/form";
import { COMPARE_MODES } from "@/lib/ads-dashboard-compare";

// Account + campaign-status selects for the Google Ads Overview. Each writes
// its value to the page URL so the server component refetches; a value of
// "all" is dropped from the query string to keep it clean.
//
function Dropdown({
  label,
  value,
  onChange,
  children,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  children: React.ReactNode;
}) {
  return (
    <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
      <span>{label}</span>
      <Select aria-label={label} value={value} onChange={(e) => onChange(e.target.value)} className="h-8 w-auto text-xs text-foreground">
        {children}
      </Select>
    </div>
  );
}

export function GoogleAdsOverviewFilters({
  accounts,
  account,
  status,
  compare,
}: {
  accounts: Array<{ id: string; name: string }>;
  account: string;
  status: string;
  compare: string;
}) {
  const router = useRouter();
  const searchParams = useSearchParams();

  // Each param is dropped from the URL only at its own default — the
  // status default is "enabled", so "all" must stay in the URL to stick.
  const DEFAULTS: Record<string, string> = { account: "all", status: "enabled", compare: "mom" };
  function set(key: string, value: string) {
    const params = new URLSearchParams(searchParams.toString());
    if (value === DEFAULTS[key]) params.delete(key);
    else params.set(key, value);
    router.push(`?${params.toString()}`);
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      <Dropdown label="Account" value={account} onChange={(v) => set("account", v)}>
        <option value="all">All accounts</option>
        {accounts.map((a) => (
          <option key={a.id} value={a.id}>
            {a.name}
          </option>
        ))}
      </Dropdown>
      <Dropdown label="Status" value={status} onChange={(v) => set("status", v)}>
        <option value="enabled">Enabled</option>
        <option value="paused">Paused</option>
        <option value="all">All</option>
      </Dropdown>
      <Dropdown label="Compare" value={compare} onChange={(v) => set("compare", v)}>
        {COMPARE_MODES.map((m) => (
          <option key={m.key} value={m.key}>
            {m.label} ({m.versus})
          </option>
        ))}
      </Dropdown>
    </div>
  );
}
