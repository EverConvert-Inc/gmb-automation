// Client-side JSON fetch for the dashboard's live drill-downs. A response
// that isn't JSON — the login page after a session expired (middleware
// redirect), or Vercel's HTML error page on a timeout — becomes a readable
// message instead of "Unexpected token '<'".
export async function fetchJson<T>(input: string, init?: RequestInit): Promise<T> {
  const res = await fetch(input, init);
  const text = await res.text();
  let body: unknown;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    if (res.redirected || res.url.includes("/login")) {
      throw new Error("Your session expired — reload the page to sign in again.");
    }
    throw new Error(
      res.status === 504
        ? "Google Ads took too long to answer — try again."
        : `Request failed (${res.status} ${res.statusText || "non-JSON response"})`,
    );
  }
  if (!res.ok) {
    const err = (body as { error?: unknown } | null)?.error;
    throw new Error(typeof err === "string" && err ? err : `Request failed (${res.status})`);
  }
  return body as T;
}
