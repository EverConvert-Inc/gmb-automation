// Shared auth gate for the portal's WhatsApp API routes. The middleware only
// decides who may reach /api/portal at all; every route still resolves the
// session itself (and gets its firm id from the session, never from the URL
// or body). Not a route.ts, and underscore-prefixed, so Next never treats it
// as an endpoint.

import { NextResponse } from "next/server";
import { requirePortalSession, type PortalSession } from "@/lib/portal/session";

export const NO_STORE = { "Cache-Control": "no-store, max-age=0" } as const;

export function portalJson(body: unknown, status: number) {
  return NextResponse.json(body, { status, headers: NO_STORE });
}

export async function requirePortalApi(): Promise<
  { session: PortalSession } | { response: NextResponse }
> {
  const session = await requirePortalSession();
  if (session.ok) return { session };
  if (session.reason === "auth_unavailable") {
    return { response: portalJson({ error: "The sign-in service is temporarily unavailable." }, 503) };
  }
  return session.reason === "not_signed_in"
    ? { response: portalJson({ error: "Not signed in." }, 401) }
    : { response: portalJson({ error: "No access." }, 403) };
}
