// Direct calls to the Google Ads API REST endpoint, for the parts of the app
// that need a newer API version than the google-ads-api package (v25) speaks:
// the Channel prioritization read and the campaign builder. Same credentials
// as everything else (developer token, the client's OAuth refresh token, the
// manager it sits under). Server-only.

import { loadEnv, normalizeCustomerId } from "./google-ads";

export const REST_API_VERSION = "v26";
const API = `https://googleads.googleapis.com/${REST_API_VERSION}`;

export async function restAccessToken(refreshToken: string): Promise<string> {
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

function headers(token: string, loginCustomerId?: string | null): Record<string, string> {
  const env = loadEnv();
  const h: Record<string, string> = {
    authorization: `Bearer ${token}`,
    "developer-token": env.developerToken,
    "content-type": "application/json",
  };
  const login = loginCustomerId ?? env.loginCustomerId;
  if (login) h["login-customer-id"] = normalizeCustomerId(login);
  return h;
}

export type RestErrorDetail = {
  errorCode?: Record<string, string>;
  message?: string;
  trigger?: { stringValue?: string };
  location?: { fieldPathElements?: Array<{ fieldName?: string; index?: number }> };
  details?: {
    policyViolationDetails?: {
      externalPolicyName?: string;
      externalPolicyDescription?: string;
      isExemptible?: boolean;
      key?: { policyName?: string; violatingText?: string };
    };
    policyFindingDetails?: { policyTopicEntries?: Array<{ topic?: string; type?: string }> };
  };
};

export class GoogleAdsRestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly errors: RestErrorDetail[],
  ) {
    super(message);
  }
}

// Google's REST error body -> its error list and one readable line.
export function restErrors(body: unknown): RestErrorDetail[] {
  const e = (body as { error?: { details?: Array<{ errors?: RestErrorDetail[] }> } })?.error;
  return e?.details?.flatMap((d) => d.errors ?? []) ?? [];
}

export function errorCodeName(e: RestErrorDetail): string | null {
  return e.errorCode ? Object.values(e.errorCode)[0] ?? null : null;
}

function toError(status: number, body: unknown): GoogleAdsRestError {
  const errors = restErrors(body);
  const first = errors[0];
  const msg = (body as { error?: { message?: string } })?.error?.message;
  const code = first ? errorCodeName(first) : null;
  return new GoogleAdsRestError([code, first?.message ?? msg ?? `HTTP ${status}`].filter(Boolean).join(": "), status, errors);
}

export async function restSearch(
  token: string,
  customerId: string,
  query: string,
  loginCustomerId?: string | null,
): Promise<Array<Record<string, unknown>>> {
  const rows: Array<Record<string, unknown>> = [];
  let pageToken: string | undefined;
  do {
    const res = await fetch(`${API}/customers/${normalizeCustomerId(customerId)}/googleAds:search`, {
      method: "POST",
      headers: headers(token, loginCustomerId),
      body: JSON.stringify(pageToken ? { query, pageToken } : { query }),
    });
    const json = (await res.json().catch(() => null)) as { results?: Array<Record<string, unknown>>; nextPageToken?: string } | null;
    if (!res.ok) throw toError(res.status, json);
    // A 200 whose body can't be read is not "no rows": callers replace
    // stored data with, and make removal decisions from, what comes back.
    if (json === null) throw new Error("Google Ads answered, but the answer couldn't be read.");
    rows.push(...(json.results ?? []));
    pageToken = json?.nextPageToken || undefined;
  } while (pageToken);
  return rows;
}

export type MutateResponse = {
  mutateOperationResponses?: Array<Record<string, { resourceName?: string } | undefined>>;
  // partialFailure only: what Google refused (the rest was applied).
  partialFailureError?: { message?: string; details?: Array<{ errors?: RestErrorDetail[] }> };
};

// GoogleAdsService.Mutate. partialFailure false (default): the whole request
// applies or none of it does. true: Google applies what it accepts and
// returns the rest in partialFailureError.
export async function restMutate(
  token: string,
  customerId: string,
  mutateOperations: unknown[],
  opts: { validateOnly: boolean; loginCustomerId?: string | null; partialFailure?: boolean },
): Promise<MutateResponse> {
  const res = await fetch(`${API}/customers/${normalizeCustomerId(customerId)}/googleAds:mutate`, {
    method: "POST",
    headers: headers(token, opts.loginCustomerId),
    body: JSON.stringify({ mutateOperations, partialFailure: !!opts.partialFailure, validateOnly: opts.validateOnly, responseContentType: "RESOURCE_NAME_ONLY" }),
  });
  const json = (await res.json().catch(() => null)) as MutateResponse | null;
  if (!res.ok) throw toError(res.status, json);
  // A real (non-dry-run) mutate whose answer can't be read: it isn't known
  // what was applied. Not a GoogleAdsRestError, so callers report "unknown".
  if (json === null && !opts.validateOnly) throw new Error("Google Ads answered, but the answer couldn't be read.");
  return json ?? {};
}
