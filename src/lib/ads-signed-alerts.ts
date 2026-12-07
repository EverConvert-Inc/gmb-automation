// Signed-case alert: one Slack message each time a signed case that came
// from ads lands in CallRail — the account, the campaign the person first
// came from, and what the case cost. Pure (message, cost, which account owns
// a case); the job is ads-signed-alerts-job.ts. Nothing is judged here.
//
// Cost of a campaign's case = what that campaign spent since its previous
// signed case (since tracking started, for its first). Computed as the
// campaign's spend since tracking started, read live from Google Ads, minus
// what its earlier cases already took — so no spend falls between two cases
// or is counted twice, whatever time of day each was found.
//
// A case with no campaign on the call (an ads number, no campaign recorded)
// can't be tied to one campaign's spend, so it shows the account's cost per
// case since tracking started instead.

import type { SignedCase } from "./ads-cost-per-case";

export type SignedAlert = {
  clientId: string;
  account: string;
  sharedWith: string[]; // other accounts on the same CallRail company (no-campaign cases)
  campaign: string | null;
  firstTouch: { at: string; source: string; form: boolean };
  // Campaign case: this case's cost. No campaign: the account's spend since tracking started.
  cost: number;
  since: "previous_case" | "tracking_start";
  sinceDate: string; // the campaign's previous case's date, or the day tracking started
  nth: number; // campaign: its nth case since tracking started; no campaign: the account's nth ads case
  trackingStart: string;
};

const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const usd = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const day = (iso: string) => `${MONTHS[Number(iso.slice(5, 7)) - 1]} ${Number(iso.slice(8, 10))}`;
const ordinal = (n: number) => {
  const s = n % 100 >= 11 && n % 100 <= 13 ? "th" : (["th", "st", "nd", "rd"][n % 10] ?? "th");
  return `${n}${s}`;
};

// This case's cost: the campaign's spend since tracking started minus what
// its earlier cases took. Google can credit back invalid clicks after the
// fact, so a tiny negative is read as $0.
export function campaignCaseCost(spendSinceTrackingStart: number, earlierCaseCosts: number[]): number {
  return Math.max(0, spendSinceTrackingStart - earlierCaseCosts.reduce((s, c) => s + c, 0));
}

// Accounts sharing a CallRail company each see the same person. One account
// owns the case: the one that has it on a campaign, else one that reads it
// as ads with no campaign, else nobody (not an ads case).
export function pickOwner<T extends { case: SignedCase | undefined }>(candidates: T[]): T | null {
  return candidates.find((c) => c.case?.fromAds && c.case.campaign) ?? candidates.find((c) => c.case?.fromAds) ?? null;
}

export function signedAlertToSlack(a: SignedAlert, appUrl: string): { text: string; blocks: unknown[] } {
  const link = `${appUrl}/ads/overview?account=${a.clientId}&status=all`;
  const touch = `${a.firstTouch.form ? "Form" : "Call"} on ${esc(a.firstTouch.source || "unknown source")} · ${day(a.firstTouch.at.slice(0, 10))}`;
  const lines = [`*Signed case · <${link}|${esc(a.account)}>*`];
  let headline: string;
  if (a.campaign) {
    const sinceText = a.since === "previous_case" ? `since its last signed case (${day(a.sinceDate)})` : `since tracking started (${day(a.sinceDate)})`;
    lines.push(`Campaign: *${esc(a.campaign)}*`);
    lines.push(a.cost < 0.5 ? `Cost: *$0* — this campaign spent nothing ${sinceText}` : `Cost: *${usd(a.cost)}* — what this campaign spent ${sinceText}`);
    headline = `${a.campaign} · ${usd(a.cost)}`;
  } else {
    lines.push(`Campaign: not on the call — came in on an ads number`);
    if (a.cost < 0.5) {
      lines.push(`Cost: *$0* — no spend in this client's linked Google Ads account since ${day(a.trackingStart)}; check it's the right account`);
      headline = "no campaign · $0 spend";
    } else {
      const per = a.cost / a.nth;
      lines.push(
        `Cost: *${usd(per)} per case* — the account spent ${usd(a.cost)} since ${day(a.trackingStart)} for ${a.nth} signed case${a.nth === 1 ? "" : "s"} from ads`,
      );
      headline = `no campaign · ${usd(per)} per case`;
    }
    if (a.sharedWith.length) {
      lines.push(`Shares its CallRail with ${esc(a.sharedWith.join(", "))} — with no campaign on the call, it could be theirs.`);
    }
  }
  lines.push(`First contact: ${touch}`);
  const countLine = a.campaign
    ? `${ordinal(a.nth)} signed case from this campaign since ${day(a.trackingStart)}`
    : `${ordinal(a.nth)} signed case from ads for this account since ${day(a.trackingStart)}`;
  return {
    text: `Signed case · ${a.account} · ${headline}`,
    blocks: [
      { type: "section", text: { type: "mrkdwn", text: lines.join("\n") } },
      { type: "context", elements: [{ type: "mrkdwn", text: countLine }] },
    ],
  };
}
