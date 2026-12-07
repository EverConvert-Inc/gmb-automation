import { NextResponse, after } from "next/server";
import { db } from "@/lib/db/client";
import {
  callSignedEvents,
  callrailWebhookSecrets,
  lsaCallrailTagCategories,
  lsaClients,
  ppcCallrailTagCategories,
  ppcClients,
} from "@/lib/db/schema";
import { eq } from "drizzle-orm";
import { decryptString } from "@/lib/crypto";
import {
  isTagChangeEvent,
  resolveCallIsReal,
  verifyCallrailWebhookSignature,
  type CallModifiedWebhookPayload,
} from "@/lib/callrail-webhook";
import { postCallrailWebhookUnconfiguredAlert } from "@/lib/alerts";
import { recomputeLsaCallrailDay } from "@/lib/lsa-sync";
import { syncCallrailForClient } from "@/lib/ppc-sync";
import { runSignedAlertsForCompany } from "@/lib/ads-signed-alerts-job";
import { postAdsSlack } from "@/lib/ads-slack";

export const runtime = "nodejs";
// 300: the signed-case alert runs after the response (see after() below) and
// can read months of CallRail calls; CallRail itself gets its 200 right away.
export const maxDuration = 300;

// Confirmed via a real webhook.site capture history: CallRail's Call
// Modified webhook only ever delivers POST — no GET verification probe
// (unlike e.g. Facebook's webhook handshake). No GET handler needed;
// Next.js returns 405 for any GET on this route, which is correct.

export async function POST(req: Request) {
  const rawBody = await req.text();
  const signature = req.headers.get("signature");

  let body: CallModifiedWebhookPayload;
  try {
    body = JSON.parse(rawBody) as CallModifiedWebhookPayload;
  } catch {
    return NextResponse.json({ error: "invalid json" }, { status: 400 });
  }

  const companyResourceId = body.company_resource_id;
  if (!companyResourceId || !body.resource_id) {
    return NextResponse.json({ error: "missing company_resource_id or resource_id" }, { status: 400 });
  }

  const secretRow = await db.query.callrailWebhookSecrets.findFirst({
    where: eq(callrailWebhookSecrets.callrailCompanyId, companyResourceId),
  });
  if (!secretRow) {
    console.warn(
      `[callrail-webhook] no webhook secret configured for company ${companyResourceId} — acknowledging without recording`,
    );
    // Deliberately 200, NOT 404. CallRail auto-disables a webhook whose
    // endpoint keeps answering non-2xx, and a company with no secret on
    // file answers identically on every single delivery — which is exactly
    // how two companies' subscriptions were silently killed, leaving their
    // signed-case data stale for months with no visible symptom (the only
    // trace was this warn-log, which nobody reads). Answering 200 keeps the
    // subscription alive so that pasting the secret later is all it takes
    // to start working, with no re-enable dance in CallRail's UI.
    //
    // The 401 on a bad signature below stays a hard reject on purpose:
    // that one is a genuine authenticity failure, not a misconfiguration,
    // and quietly 200-ing it would mean accepting unverified payloads.
    try {
      await postCallrailWebhookUnconfiguredAlert({
        callrailCompanyId: companyResourceId,
        callrailCallId: body.resource_id,
      });
    } catch (err) {
      // Never let a Slack hiccup turn this back into a non-2xx response —
      // that would re-create the exact auto-disable this branch exists to
      // prevent. Raw err (not `(err as Error).message`) so a non-Error
      // rejection still logs something useful.
      console.error(
        `[callrail-webhook] failed to post unconfigured-secret alert for company ${companyResourceId}:`,
        err,
      );
    }
    return NextResponse.json({
      ok: true,
      recorded: false,
      reason: "not configured",
    });
  }

  const secret = decryptString(secretRow.secretEncrypted);
  if (!verifyCallrailWebhookSignature(rawBody, signature, secret)) {
    console.warn(
      `[callrail-webhook] signature verification failed for company ${companyResourceId}, call ${body.resource_id}`,
    );
    return NextResponse.json({ error: "invalid signature" }, { status: 401 });
  }

  if (!isTagChangeEvent(body.changes)) {
    return NextResponse.json({ ok: true, recorded: false, reason: "not a tag change" });
  }

  const trackerName = body.source_name ?? body.formatted_tracking_source ?? "";
  const tags = body.tags ?? [];

  const [ppcCandidates, lsaCandidates] = await Promise.all([
    db.query.ppcClients.findMany({
      where: eq(ppcClients.callrailCompanyId, companyResourceId),
    }),
    db.query.lsaClients.findMany({
      where: eq(lsaClients.callrailCompanyId, companyResourceId),
    }),
  ]);

  let isReal = false;
  // Collected (not short-circuited via break, as this used to do — that
  // silently ignored every PPC client past the first match when two
  // shared one CallRail company) so a tag change on a call can trigger a
  // recompute for every matched PPC client below, not just the first.
  const matchedPpcClientIds: string[] = [];
  // Whether the call now carries one of a PPC client's Signed (real) tags,
  // whatever number it came in on — the signed-case alert decides itself
  // whether the person first came from ads (often a different call).
  let signedForPpc = false;
  const tagsLower = tags.map((t) => t.trim().toLowerCase());
  for (const client of ppcCandidates) {
    const tagCategories = (
      await db.query.ppcCallrailTagCategories.findMany({
        where: eq(ppcCallrailTagCategories.ppcClientId, client.id),
      })
    ).map((c) => ({ ...c, rollup: c.rollup as "real" | "junk" }));
    const realTags = tagCategories.filter((c) => c.rollup === "real").map((c) => c.callrailTagName.trim().toLowerCase());
    if ((realTags.length ? realTags : ["signed"]).some((t) => tagsLower.includes(t))) signedForPpc = true;
    if (resolveCallIsReal(trackerName, tags, client.signedCaseNameFilters, tagCategories)) {
      isReal = true;
      matchedPpcClientIds.push(client.id);
    }
  }
  // Checked independently of the PPC loop above (never short-circuited by
  // it) — decides which LSA clients get their own call_signed_events row
  // and true-sign-date correction triggered below (see
  // recomputeLsaCallrailDay). Two lsa_clients can share one CallRail
  // company, each with its own tag-category config — a call matching
  // both gets one row PER client (see the per-client insert loop below),
  // never a single shared row. A call that's `isReal` only via a PPC
  // match (matchedLsaClientIds empty) records no call_signed_events row
  // at all — that table has exactly one consumer (lsa-sync.ts's redirect
  // logic), so there's nothing to key a PPC-only row against.
  const matchedLsaClientIds: string[] = [];
  for (const client of lsaCandidates) {
    const tagCategories = (
      await db.query.lsaCallrailTagCategories.findMany({
        where: eq(lsaCallrailTagCategories.lsaClientId, client.id),
      })
    ).map((c) => ({ ...c, rollup: c.rollup as "real" | "junk" }));
    if (resolveCallIsReal(trackerName, tags, client.signedCaseNameFilters, tagCategories)) {
      isReal = true;
      matchedLsaClientIds.push(client.id);
    }
  }

  console.log(
    `[callrail-webhook] call ${body.resource_id}: isReal=${isReal}, matchedPpcClientIds=${JSON.stringify(matchedPpcClientIds)}, matchedLsaClientIds=${JSON.stringify(matchedLsaClientIds)}, start_time=${body.start_time ?? "(missing)"}, tags=${JSON.stringify(tags)}, tracker=${trackerName}`,
  );

  // PPC has no call_signed_events-style redirect (a tag change never
  // moves a call's contribution to a DIFFERENT date the way LSA's
  // true-sign-date correction does) — it only ever needs THIS call's own
  // origin day recomputed, so this is a direct single-day
  // syncCallrailForClient call per matched client, no persisted event
  // table needed for dedup. Recomputing the same day twice (e.g. a
  // second tag added minutes later, or a webhook retry) is a harmless,
  // idempotent overwrite, not a bug — see syncCallrailForClient's
  // onConflictDoUpdate. This is the fix for the confirmed staleness bug:
  // without it, a tag landing after a call's origin day ages out of the
  // daily cron's yesterday-only window (or the 30-day Sync Now window)
  // never gets reflected in ppc_callrail_daily at all.
  if (matchedPpcClientIds.length > 0 && body.start_time) {
    const callDate = body.start_time.slice(0, 10);
    for (const ppcClientId of matchedPpcClientIds) {
      console.log(
        `[callrail-webhook] call ${body.resource_id}: triggering syncCallrailForClient(${ppcClientId}, ${callDate})`,
      );
      try {
        await syncCallrailForClient(ppcClientId, {
          fromDate: callDate,
          toDate: callDate,
          triggeredBy: "webhook",
          skipGoogleAds: true,
        });
        console.log(
          `[callrail-webhook] call ${body.resource_id}: syncCallrailForClient(${ppcClientId}, ${callDate}) completed without throwing`,
        );
      } catch (err) {
        console.error(
          `[callrail-webhook] PPC day recompute failed for ppc_client ${ppcClientId}, call ${body.resource_id}:`,
          (err as Error).message,
        );
      }
    }
  } else if (matchedPpcClientIds.length > 0 && !body.start_time) {
    console.warn(
      `[callrail-webhook] call ${body.resource_id} matched ${matchedPpcClientIds.length} PPC client(s) but payload had no start_time — skipping the day recompute entirely`,
    );
  }

  if (isReal) {
    if (matchedLsaClientIds.length === 0) {
      console.log(
        `[callrail-webhook] call ${body.resource_id}: isReal via PPC-only match (no matched LSA client) — no call_signed_events row to record`,
      );
    } else if (!body.start_time) {
      console.warn(
        `[callrail-webhook] call ${body.resource_id} matched ${matchedLsaClientIds.length} LSA client(s) but payload had no start_time — skipping call_signed_events and the true-sign-date correction entirely`,
      );
    } else {
      const callDate = body.start_time.slice(0, 10);
      // Same signedAt for every matched client's row — they're all
      // recording the SAME real-world sign moment, just once per client
      // (see the lsaClientId comment on callSignedEvents in schema.ts).
      const signedAt = new Date();
      for (const lsaClientId of matchedLsaClientIds) {
        // .returning() distinguishes a genuinely NEW transition from a
        // repeat delivery/no-op conflict for THIS client — the
        // true-sign-date correction below must only ever run once per
        // (call, lsa_client), matching the unique constraint's own
        // idempotency guarantee.
        const inserted = await db
          .insert(callSignedEvents)
          .values({
            callrailCallId: body.resource_id,
            callrailCompanyId: companyResourceId,
            lsaClientId,
            signedAt,
          })
          .onConflictDoNothing()
          .returning();

        console.log(
          `[callrail-webhook] call ${body.resource_id}, lsa_client ${lsaClientId}: call_signed_events insert ${inserted.length > 0 ? "NEW (row created)" : "conflict (already existed — no-op)"}`,
        );

        if (inserted.length === 0) {
          console.log(
            `[callrail-webhook] call ${body.resource_id}, lsa_client ${lsaClientId}: correction NOT triggered (already recorded for this client)`,
          );
          continue;
        }

        console.log(
          `[callrail-webhook] call ${body.resource_id}: triggering recomputeLsaCallrailDay(${lsaClientId}, ${callDate})`,
        );
        try {
          await recomputeLsaCallrailDay(lsaClientId, callDate);
          console.log(
            `[callrail-webhook] call ${body.resource_id}: recomputeLsaCallrailDay(${lsaClientId}, ${callDate}) completed without throwing`,
          );
        } catch (err) {
          console.error(
            `[callrail-webhook] true-sign-date correction failed for lsa_client ${lsaClientId}, call ${body.resource_id}:`,
            (err as Error).message,
          );
        }
      }
    }
  }

  // Signed-case Slack alert, right away for this company (the hourly cron
  // is the safety net). After the response, so CallRail never waits on it.
  if (signedForPpc) {
    const appUrl = process.env.NEXT_PUBLIC_APP_URL?.trim() || "https://gmb-automation.vercel.app";
    after(async () => {
      try {
        const run = await runSignedAlertsForCompany(companyResourceId, {
          appUrl,
          callDate: body.start_time?.slice(0, 10),
          post: async (m) => ({ sent: (await postAdsSlack({ text: m.text, blocks: m.blocks })).sent }),
        });
        console.log(`[callrail-webhook] call ${body.resource_id}: signed-case alert run`, JSON.stringify(run));
      } catch (err) {
        console.error(`[callrail-webhook] call ${body.resource_id}: signed-case alert run failed:`, err);
      }
    });
  }

  return NextResponse.json({ ok: true, recorded: isReal });
}
