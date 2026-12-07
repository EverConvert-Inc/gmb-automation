// Signed-case alert: one Slack message each time a signed case that came
// from ads lands in CallRail — the account, the campaign the person first
// came from, and what the case cost. Pure (message + cost window); the job
// is ads-signed-alerts-job.ts. Nothing is judged here.
//
// Cost of a case = what its campaign spent since that campaign's previous
// signed case, or since tracking started for the account when it's the
// first one. A case with no campaign on the call (a PPC number with no
// campaign) is costed against the whole account's spend the same way.

import { addDays } from "./ads-account-health";

export type SignedAlert = {
  clientId: string;
  accounts: string[]; // usually one; more when accounts share a CallRail company and the call had no campaign
  campaign: string | null;
  firstTouch: { at: string; source: string; form: boolean };
  cost: number;
  costFrom: string; // first day counted
  costTo: string | null; // last day counted; null = live from Google Ads, through the moment of the alert
  costStale?: boolean; // Google Ads couldn't be read live: stored spend, which stops at yesterday
  since: "previous_case" | "tracking_start" | "same_day"; // same_day: its last case was found today too
  nth: number; // this campaign's (or account's) nth case since tracking started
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

// The first day a new case's cost counts from: the day after the previous
// case was detected, or the day tracking started.
export function costWindowStart(previousDetected: string | null, trackingStart: string, today: string): { from: string; since: SignedAlert["since"] } {
  if (!previousDetected) return { from: trackingStart, since: "tracking_start" };
  if (previousDetected >= today) return { from: today, since: "same_day" };
  const after = addDays(previousDetected, 1);
  return after > trackingStart ? { from: after, since: "previous_case" } : { from: trackingStart, since: "tracking_start" };
}

export function signedAlertToSlack(a: SignedAlert, appUrl: string): { text: string; blocks: unknown[] } {
  const account = a.accounts.join(" / ");
  const link = `${appUrl}/ads/overview?account=${a.clientId}&status=all`;
  const what = a.campaign ? "this campaign" : "the account";
  const range = `${day(a.costFrom)} – ${a.costTo ? day(a.costTo) : "now"}${a.costStale ? ", today's spend not in yet" : ""}`;
  const costLine =
    a.since !== "same_day" && a.cost < 0.5
      ? a.campaign
        ? `*$0* — this campaign spent nothing (${range})`
        : `*$0* — no spend in this client's linked Google Ads account (${range}); check it's the right account`
      : a.since === "same_day"
      ? `*$0* — ${what === "this campaign" ? "its" : "the account's"} last signed case was also today, and today's spend went to that one`
      : a.since === "previous_case"
        ? `*${usd(a.cost)}* — what ${what} spent since its last signed case (${range})`
        : `*${usd(a.cost)}* — what ${what} spent since tracking started (${range})`;
  const touch = `${a.firstTouch.form ? "Form" : "Call"} on ${esc(a.firstTouch.source || "unknown source")} · ${day(a.firstTouch.at.slice(0, 10))}`;
  const lines = [
    `*Signed case · <${link}|${esc(account)}>*`,
    a.campaign ? `Campaign: *${esc(a.campaign)}*` : `Campaign: not on the call — came in on an ads number`,
    `Cost: ${costLine}`,
    `First contact: ${touch}`,
  ];
  const countLine = `${ordinal(a.nth)} signed case from ${a.campaign ? "this campaign" : "ads with no campaign on the call"} since ${day(a.trackingStart)}`;
  return {
    text: `Signed case · ${account}${a.campaign ? ` · ${a.campaign}` : ""} · ${usd(a.cost)}`,
    blocks: [
      { type: "section", text: { type: "mrkdwn", text: lines.join("\n") } },
      { type: "context", elements: [{ type: "mrkdwn", text: countLine }] },
    ],
  };
}
