import { NextResponse } from "next/server";
import { z } from "zod";
import { getAdsDashboardClient } from "@/lib/queries-ads-dashboard";
import { checkBuild, createBuild } from "@/lib/google-ads-build";
import { stringifyError } from "@/lib/leads/sync";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const runtime = "nodejs";
export const maxDuration = 300;

// Vercel caps a request body at 4.5 MB; a build file is far smaller.
const MAX_FILE_CHARS = 4_000_000;

// all: build everything Google accepts (flagged items listed to fix);
// clean: leave flagged items out too.
const Mode = z.enum(["all", "clean"]);

const Body = z.discriminatedUnion("action", [
  z.object({ action: z.literal("check"), file: z.string().min(1).max(MAX_FILE_CHARS), mode: Mode }),
  z.object({
    action: z.literal("create"),
    file: z.string().min(1).max(MAX_FILE_CHARS),
    mode: Mode,
    fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
    // Google's exemption requests from the dry run (the fingerprint proves
    // they're the ones it accepted).
    exemptions: z
      .array(
        z.union([
          z.object({ index: z.number().int().min(0), kind: z.literal("keyword"), keys: z.array(z.object({ policyName: z.string(), violatingText: z.string().optional() })).min(1) }),
          z.object({ index: z.number().int().min(0), kind: z.literal("ad"), topics: z.array(z.string()).min(1) }),
        ]),
      )
      .max(20_000),
  }),
]);

// Campaign builder for one PPC client's Google Ads account. "check" reads
// the Editor file, resolves it against the live account and has Google
// dry-run it (nothing is created). "create" redoes all of that from the
// file and creates the build — all of it, paused, or none of it — only if
// it is exactly the request that was checked. Auth rides on the normal
// Supabase middleware gate over /api/ads/*.
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!UUID.test(id)) return NextResponse.json({ error: "invalid client id" }, { status: 400 });
  let body: z.infer<typeof Body>;
  try {
    body = Body.parse(await req.json());
  } catch (err) {
    return NextResponse.json({ error: err instanceof z.ZodError ? "The upload wasn't a readable build file." : stringifyError(err) }, { status: 400 });
  }
  const client = await getAdsDashboardClient(id);
  if (!client) return NextResponse.json({ error: "client not found" }, { status: 404 });
  if (!client.googleAdsCustomerId || !client.googleAdsOauthTokenId) {
    return NextResponse.json({ error: "This account isn't linked to Google Ads." }, { status: 400 });
  }
  try {
    if (body.action === "check") return NextResponse.json({ check: await checkBuild(id, body.file, body.mode) });
    const result = await createBuild(id, body.file, body.mode, body.fingerprint, body.exemptions);
    console.log(`[campaign-build] ${client.name} (${client.googleAdsCustomerId}): ${result.ok ? `created ${result.campaigns.map((c) => `${c.name} [${c.id}]`).join(", ")}` : `not created — ${result.error}`}`);
    return NextResponse.json({ result }, { status: result.ok ? 200 : 409 });
  } catch (err) {
    return NextResponse.json({ error: stringifyError(err) }, { status: 502 });
  }
}
