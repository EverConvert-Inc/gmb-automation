// The v26 read for Channel prioritization (see ads-channel-priority.ts for
// what it is and how it's judged). READ-ONLY: two GAQL searches against the
// Google Ads API v26 REST endpoint (google-ads-rest.ts) with the app's
// existing credentials. Server-only.

import { restAccessToken, restSearch } from "./google-ads-rest";

export type AccountChannelSettings = {
  byBudgetId: Map<string, unknown>; // budget id -> budget_network_settings.settings (unset = absent)
  account: unknown; // customer default settings, or undefined
};

export async function readAccountChannelSettings(
  refreshToken: string,
  customerId: string,
  loginCustomerId?: string | null,
): Promise<AccountChannelSettings> {
  const token = await restAccessToken(refreshToken);
  const [budgets, customer] = await Promise.all([
    restSearch(token, customerId, "SELECT campaign_budget.id, campaign_budget.budget_network_settings.settings FROM campaign_budget", loginCustomerId),
    restSearch(token, customerId, "SELECT customer_budget_network_setting.budget_network_settings.settings FROM customer_budget_network_setting", loginCustomerId),
  ]);
  const byBudgetId = new Map<string, unknown>();
  for (const r of budgets) {
    const b = (r.campaignBudget ?? {}) as { id?: string | number; budgetNetworkSettings?: { settings?: unknown } };
    if (b.id !== undefined && b.budgetNetworkSettings?.settings) byBudgetId.set(String(b.id), b.budgetNetworkSettings.settings);
  }
  const c = (customer[0]?.customerBudgetNetworkSetting ?? {}) as { budgetNetworkSettings?: { settings?: unknown } };
  return { byBudgetId, account: c.budgetNetworkSettings?.settings };
}
