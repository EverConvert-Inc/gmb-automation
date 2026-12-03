"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { Select } from "@/components/ui/form";

// Window selector for the reconciliation report. Writes ?days to the URL so the
// server component refetches.
export function GoogleAdsReconciliationFilters({ days }: { days: number }) {
  const router = useRouter();
  const searchParams = useSearchParams();

  function set(value: string) {
    const params = new URLSearchParams(searchParams.toString());
    if (value === "30") params.delete("days");
    else params.set("days", value);
    router.push(`?${params.toString()}`);
  }

  return (
    <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
      <span id="recon-window-label">Window</span>
      <Select
        aria-labelledby="recon-window-label"
        value={String(days)}
        onChange={(e) => set(e.target.value)}
        className="h-8 w-auto text-xs text-foreground"
      >
        <option value="7">Last 7 days</option>
        <option value="14">Last 14 days</option>
        <option value="30">Last 30 days</option>
      </Select>
    </div>
  );
}
