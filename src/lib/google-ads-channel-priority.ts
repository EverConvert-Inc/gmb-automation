// The v26 read for Channel prioritization (see ads-channel-priority.ts for
// what it is and how it's judged). READ-ONLY: two GAQL searches against the
// Google Ads API v26 REST endpoint with the app's existing credentials — the
// only place in the app that talks to v26; everything else stays on the
// google-ads-api package's v25. Server-only.

import { loadEnv, normalizeCustomerId } from "./google-ads";

const API = "https://googleads.googleapis.com/v26";

async function accessToken(refreshToken: string): Promise<string> {
  const env = loadEnv();
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: env.clientId,
      client_secret: env.clientSecret,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    }),
  });
  const json = (await res.json().catch(() => ({}))) as { access_token?: string; error_description?: string; error?: string };
  if (!res.ok || !json.access_token) {
    throw new Error(`Google OAuth token refresh failed: ${json.error_description ?? json.error ?? res.status}`);
  }
  return json.access_token;
}

// Google's REST error body -> one readable line (e.g. a not-allowlisted
// account, or a field this version rejects).
function apiError(status: number, body: unknown): string {
  const e = (body as { error?: { message?: string; details?: Array<{ errors?: Array<{ message?: string; errorCode?: Record<string, string> }> }> } })?.error;
  const first = e?.details?.flatMap((d) => d.errors ?? [])[0];
  const code = first?.errorCode ? Object.values(first.errorCode)[0] : null;
  return [code, first?.message ?? e?.message ?? `HTTP ${status}`].filter(Boolean).join(": ");
}

async function searchV26(token: string, customerId: string, query: string, loginCustomerId?: string | null): Promise<Array<Record<string, unknown>>> {
  const env = loadEnv();
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    "developer-token": env.developerToken,
    "content-type": "application/json",
  };
  const login = loginCustomerId ?? env.loginCustomerId;
  if (login) headers["login-customer-id"] = normalizeCustomerId(login);
  const rows: Array<Record<string, unknown>> = [];
  let pageToken: string | undefined;
  do {
    const res = await fetch(`${API}/customers/${normalizeCustomerId(customerId)}/googleAds:search`, {
      method: "POST",
      headers,
      body: JSON.stringify(pageToken ? { query, pageToken } : { query }),
    });
    const json = (await res.json().catch(() => null)) as { results?: Array<Record<string, unknown>>; nextPageToken?: string } | null;
    if (!res.ok) throw new Error(apiError(res.status, json));
    rows.push(...(json?.results ?? []));
    pageToken = json?.nextPageToken || undefined;
  } while (pageToken);
  return rows;
}

export type AccountChannelSettings = {
  byBudgetId: Map<string, unknown>; // budget id -> budget_network_settings.settings (unset = absent)
  account: unknown; // customer default settings, or undefined
};

export async function readAccountChannelSettings(
  refreshToken: string,
  customerId: string,
  loginCustomerId?: string | null,
): Promise<AccountChannelSettings> {
  const token = await accessToken(refreshToken);
  const [budgets, customer] = await Promise.all([
    searchV26(token, customerId, "SELECT campaign_budget.id, campaign_budget.budget_network_settings.settings FROM campaign_budget", loginCustomerId),
    searchV26(token, customerId, "SELECT customer_budget_network_setting.budget_network_settings.settings FROM customer_budget_network_setting", loginCustomerId),
  ]);
  const byBudgetId = new Map<string, unknown>();
  for (const r of budgets) {
    const b = (r.campaignBudget ?? {}) as { id?: string | number; budgetNetworkSettings?: { settings?: unknown } };
    if (b.id !== undefined && b.budgetNetworkSettings?.settings) byBudgetId.set(String(b.id), b.budgetNetworkSettings.settings);
  }
  const c = (customer[0]?.customerBudgetNetworkSetting ?? {}) as { budgetNetworkSettings?: { settings?: unknown } };
  return { byBudgetId, account: c.budgetNetworkSettings?.settings };
}
