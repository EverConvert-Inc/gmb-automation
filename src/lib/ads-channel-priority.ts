// Google Ads "Channel prioritization and budget allocation" (launched Oct
// 2026): per channel — Google Search, Search partners, Google Display
// Network — a priority (High / Low) and, for Low channels, a cap on the share
// of the daily budget; a 0% cap means Google won't spend there at all. It is
// how Search partners and Display are now actually controlled, alongside the
// older Networks checkboxes.
//
// This file is the pure part (parsing and judging); the v26 read is in
// google-ads-channel-priority.ts.
//
// READ-ONLY. It's only in the Google Ads API from v26.1, while the rest of
// the app runs on the google-ads-api package's v25. Rather than move every
// sync to v26, this one read calls the v26 REST endpoint directly with the
// same credentials. Nothing here writes.
//
// Where the setting lives (v26 reference): campaign_budget
// .budget_network_settings (so a shared budget carries one setting for all
// its campaigns); when that is unset the account default applies
// (customer_budget_network_setting); when neither is saved the UI shows
// "All channels set to high priority".
//
// Not documented by Google, so not assumed: whether the old
// network_settings booleans change when a cap is 0. The Audit therefore
// treats a channel as reachable only when its checkbox is on AND it isn't
// capped at 0%, and shows both facts side by side.

export type ChannelKey = "search" | "partners" | "display";
export type ChannelSetting = { priority: "high" | "low" | null; capPct: number | null };
export type ChannelSettings = Record<ChannelKey, ChannelSetting>;
export type ChannelSource = "budget" | "account" | "default";
export type CampaignChannels = { source: ChannelSource; channels: ChannelSettings };

const CHANNEL_BY_API: Record<string, ChannelKey> = {
  OWNED_AND_OPERATED: "search", // Google's own properties: Search (and YouTube/Discover for other types)
  SEARCH_PARTNER: "partners",
  GOOGLE_DISPLAY: "display",
};

// Nothing saved anywhere: the UI's "All channels set to high priority".
export const DEFAULT_CHANNELS: ChannelSettings = {
  search: { priority: "high", capPct: null },
  partners: { priority: "high", capPct: null },
  display: { priority: "high", capPct: null },
};

type ApiSetting = {
  advertisingChannelType?: string;
  channelPriorities?: Array<{ priorityTier?: string; networkChannels?: string[] }>;
  budgetCaps?: Array<{ networkChannel?: string; capPercentMillis?: string | number }>;
};

// One budget's (or the account's) settings list -> the entry for a campaign
// type, as our three channels. Null when there's no entry for that type.
export function channelsFor(settings: unknown, channelType: string): ChannelSettings | null {
  if (!Array.isArray(settings)) return null;
  const entry = (settings as ApiSetting[]).find((s) => s.advertisingChannelType === channelType);
  if (!entry) return null;
  const out: ChannelSettings = {
    search: { priority: null, capPct: null },
    partners: { priority: null, capPct: null },
    display: { priority: null, capPct: null },
  };
  for (const p of entry.channelPriorities ?? []) {
    const priority = p.priorityTier === "TIER1" ? "high" : p.priorityTier === "TIER2" ? "low" : null;
    for (const ch of p.networkChannels ?? []) {
      const key = CHANNEL_BY_API[ch];
      if (key) out[key].priority = priority;
    }
  }
  for (const cap of entry.budgetCaps ?? []) {
    const key = CHANNEL_BY_API[cap.networkChannel ?? ""];
    const millis = Number(cap.capPercentMillis ?? NaN);
    // 100,000 millis = 100%.
    if (key && Number.isFinite(millis)) out[key].capPct = millis / 1000;
  }
  return out;
}

// The settings that apply to one campaign: its budget's, else the account
// default for its type, else Google's all-high default.
export function resolveChannels(
  budgetSettings: unknown,
  accountSettings: unknown,
  channelType: string,
): CampaignChannels {
  const own = channelsFor(budgetSettings, channelType);
  if (own) return { source: "budget", channels: own };
  const account = channelsFor(accountSettings, channelType);
  if (account) return { source: "account", channels: account };
  return { source: "default", channels: DEFAULT_CHANNELS };
}

// Can ads actually reach this channel? Its checkbox must be on, and it must
// not be capped at 0% of the budget.
export function channelReachable(checkbox: boolean, setting: ChannelSetting | undefined): boolean {
  return checkbox && setting?.capPct !== 0;
}

export function describeChannel(s: ChannelSetting): string {
  const priority = s.priority === "high" ? "High priority" : s.priority === "low" ? "Low priority" : "No priority set";
  return s.capPct === null ? priority : `${priority}, max ${s.capPct}% of budget`;
}

