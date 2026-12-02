// Shared number/label formatters for the Google Ads workspace, so the
// server page and the client-side expandable table render identically.

export const money0 = (n: number) =>
  n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });

export const money2 = (n: number) =>
  n.toLocaleString("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 });

export const int = (n: number) => Math.round(n).toLocaleString("en-US");

export const conv1 = (n: number) => (Math.round(n * 10) / 10).toLocaleString("en-US");

export const pct2 = (r: number | null) => (r === null ? "—" : `${(r * 100).toFixed(2)}%`);

export const pacePct = (p: number | null) => (p === null ? "—" : `${Math.round(p * 100)}%`);

export const signedMoney = (n: number) => `${n >= 0 ? "+" : "−"}${money0(Math.abs(n))}`;

const TYPE_LABELS: Record<string, string> = {
  SEARCH: "Search",
  PERFORMANCE_MAX: "PMax",
  DISPLAY: "Display",
  VIDEO: "Video",
  SHOPPING: "Shopping",
  LOCAL_SERVICES: "LSA",
  DEMAND_GEN: "Demand Gen",
  MULTI_CHANNEL: "Multi-channel",
};

// Humanises a Google enum name (channel type, ad group type, ad type, …):
// known channel types get a short label, anything else becomes Title Case.
export function enumLabel(t: string | null): string {
  if (!t) return "—";
  return (
    TYPE_LABELS[t] ??
    t.replace(/_/g, " ").toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase())
  );
}

// Every list of campaigns / ad groups / ads in the Google Ads section puts
// running things first: Enabled, then Paused, then anything else (Removed,
// unknown). Use as the first sort key, then the list's own order.
export function statusRank(status: string | null | undefined): number {
  return status === "ENABLED" ? 0 : status === "PAUSED" ? 1 : 2;
}
