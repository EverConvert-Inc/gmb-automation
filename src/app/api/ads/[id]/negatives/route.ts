import { NextResponse } from "next/server";
import { z } from "zod";
import { getAdsDashboardClient } from "@/lib/queries-ads-dashboard";
import { checkNegatives, createNegatives, negativeDestinations, undoNegatives } from "@/lib/google-ads-negatives";
import { NEGATIVE_LIMITS } from "@/lib/ads-negative-ops";
import { getSupabaseServerClient } from "@/lib/supabase/server";
import { stringifyError } from "@/lib/leads/sync";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GoogleId = z.string().regex(/^\d{1,20}$/);

export const runtime = "nodejs";
export const maxDuration = 300;

const Item = z.object({
  text: z.string().min(1).max(200),
  matchType: z.enum(["EXACT", "PHRASE", "BROAD"]),
  campaignIds: z.array(GoogleId).max(200),
  adGroupIds: z.array(GoogleId).max(500),
});
const Destination = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("campaign") }),
  z.object({ kind: z.literal("ad_group") }),
  z.object({ kind: z.literal("list"), sharedSetId: GoogleId }),
]);
const Items = z.array(Item).min(1).max(NEGATIVE_LIMITS.items);

const Body = z.discriminatedUnion("action", [
  z.object({ action: z.literal("destinations") }),
  z.object({ action: z.literal("check"), items: Items, destination: Destination }),
  z.object({ action: z.literal("create"), items: Items, destination: Destination, fingerprint: z.string().regex(/^[0-9a-f]{64}$/) }),
  z.object({
    action: z.literal("undo"),
    sendId: z.string().regex(UUID),
    // Omitted = everything still in place from that batch.
    resourceNames: z.array(z.string().regex(/^customers\/\d+\/(campaignCriteria|adGroupCriteria|sharedCriteria)\/\d+~\d+$/)).min(1).max(NEGATIVE_LIMITS.operations).optional(),
  }),
]);

// Negative keywords for one PPC client's Google Ads account, from the
// search-terms review. "destinations" lists the shared negative lists this
// account can add to. "check" reads the account live and has Google dry-run
// the additions (nothing is applied). "create" adds them — only if the
// request is exactly the one that was checked. "undo" removes negatives
// from one recorded batch — only ones this app added, never anything else.
// Auth rides on the normal Supabase
// middleware gate over /api/ads/*.
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!UUID.test(id)) return NextResponse.json({ error: "invalid client id" }, { status: 400 });
  let body: z.infer<typeof Body>;
  try {
    body = Body.parse(await req.json());
  } catch (err) {
    return NextResponse.json({ error: err instanceof z.ZodError ? "That selection couldn't be read." : stringifyError(err) }, { status: 400 });
  }
  const client = await getAdsDashboardClient(id);
  if (!client) return NextResponse.json({ error: "client not found" }, { status: 404 });
  if (!client.googleAdsCustomerId || !client.googleAdsOauthTokenId) {
    return NextResponse.json({ error: "This account isn't linked to Google Ads." }, { status: 400 });
  }
  try {
    if (body.action === "destinations") return NextResponse.json(await negativeDestinations(id));
    if (body.action === "check") return NextResponse.json({ check: await checkNegatives(id, body.items, body.destination) });
    let email = "";
    try {
      email = (await (await getSupabaseServerClient()).auth.getUser()).data.user?.email ?? "";
    } catch {
      // The middleware already required a signed-in user; the name is only for the record.
    }
    if (body.action === "undo") {
      const undo = await undoNegatives(id, body.sendId, body.resourceNames ?? null, email);
      console.log(
        `[negatives] ${client.name}: undo ${undo.ok ? `removed ${undo.removed.length}, already gone ${undo.alreadyGone.length}, kept ${undo.kept.length}` : `failed — ${undo.error}`}`,
      );
      return NextResponse.json({ undo }, { status: undo.ok ? 200 : 409 });
    }
    const result = await createNegatives(id, body.items, body.destination, body.fingerprint, email);
    console.log(
      `[negatives] ${client.name}: ${result.ok ? `created ${result.created.length}, refused ${result.refused.length}, skipped ${result.skipped.length}` : `not created — ${result.error}`}`,
    );
    return NextResponse.json({ result }, { status: result.ok ? 200 : 409 });
  } catch (err) {
    return NextResponse.json({ error: stringifyError(err) }, { status: 502 });
  }
}
