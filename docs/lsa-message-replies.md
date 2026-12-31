# LSA message auto-replies

Automated, intent-aware replies to **Local Services Ads message leads** — the half of
LSA lead handling where the prospect's own text is right there in the lead, so there's
no call to find, no transcript, no matching (that's the LSA *rating* feature's job).

## Why this exists

Today every LSA message gets the same generic auto-reply — a "thanks, we'll review and
get back to you" that fires on **everything**: real injury cases, out-of-area people,
wrong practice area, and outright spam. That's actively harmful:

- It tells Google we *engaged* the lead, so Google treats junk and out-of-scope messages
  as good, real leads. That skews the account and keeps the junk coming.
- A real prospect in the wrong practice area is strung along instead of being told plainly
  we can't help.

We want the opposite: understand what the person actually wants, and reply appropriately —
**take it** or **turn it away** — so Google's signal reflects reality.

## What it does

For each MESSAGE lead in the window, it reads the **customer's own message(s)** (Google
conversation `participant_type = 3`; the firm's own auto-reply is `type 2` and is never
read as the customer's intent), then decides one of three actions:

| Action | When | Reply sent |
|---|---|---|
| **take** | Genuine prospect whose matter fits what the firm takes | "Yes, we can help — we'll call you ASAP; feel free to call us too." |
| **decline** | Spam, a solicitation, or a genuine matter the firm does **not** take | "Thanks, but this isn't something we can help with." — so Google logs a **bad lead** instead of a strung-along one. |
| **skip** | Duplicate / existing client, genuinely not ready, intent unclear, or **no intake policy configured** | Nothing — left for a human. |

Spam is **declined, not ignored**: we'd rather tell Google "bad lead" than leave it to sit
looking engaged.

## How the decision is made

A Gemini call reads the message and returns a classification; **code** (not the model)
owns the final take/decline/skip, so it stays auditable. See
[`src/lib/lsa-lead-reply.ts`](../src/lib/lsa-lead-reply.ts) (`decideReply`,
`replySystemInstruction`).

### Authority = the firm's own intake policy, not Google

Whether a genuine matter is **taken** is judged against a per-firm, plain-English
**intake policy** (`lsa_clients.intake_policy`), written by us: the matters the firm takes
and the ones it declines, in their words.

**Google's LSA service list is deliberately NOT used for this.** After the LSA → Performance
Max migration, the Ads API returns the whole category *catalog* (every service in the
category, all flagged "enabled") off a now-paused campaign — not the firm's actual
selection. Confirmed live against a real account. Trusting it made the bot "take" matters
the firm clearly declines (e.g. assault).

A firm with **no policy set** is skipped, never guessed. So no firm auto-replies to genuine
leads until its policy is saved — switching on is per-firm and deliberate.

### Judge the whole matter, not the incident type

The fit decision looks at what the client actually describes — **not** just the kind of
incident. The model is told to work out:

- Did the **client themselves** suffer a qualifying injury? (For an injury firm, a
  property-damage-only wreck with no injury is **not** a case.)
- Is it an **excluded** matter type? (An exclusion wins even when the incident is on the
  take list — a brutal beating that is also an *assault* the firm excludes is declined.)
- Which **side** is the client on? (A PI firm acts for the injured plaintiff, not someone
  who is **being sued** / at fault / wants a defense.)

Real misfires this prevents (all previously auto-"taken"): a basketball-game assault, a
prison beating (federal civil-rights, not PI), a property-damage-only auto claim, and a
dog-fight where the client was the defendant being sued.

### Replies are localized

The reply goes out in the **language the client wrote in**. The two canonical English
messages above are the source of truth; the same Gemini call renders them faithfully in the
client's language (Spanish in → Spanish out), and falls back to the English original if the
translation is blank. Internal fields (matter, reasoning) stay English for the ops team.

## Current status — DRY RUN ONLY

**Nothing is sent to Google yet.** No code path calls `AppendLeadConversation` (the real
LSA message-send API) or any other Google write. The grader records what it *would* reply,
stored to `lsa_lead_replies` (status `proposed`), for review on **`/lsa/replies`**. The
live sender is deferred and will be behind a per-firm allowlist, same as the rating
feature's `leadRatingEnabled`.

## How to configure a firm

Set the firm's intake policy in the UI: **`/lsa/clients` → pick the firm → the top
"Intake policy — automated message replies" card → paste the policy → Save**. This writes
through the normal authenticated route; there is intentionally no way to set it from a
script or cron (client settings sit behind the login).

## How to grade (populate `/lsa/replies`)

CRON_SECRET-gated route, **not** in `vercel.json` (temporary-diagnostic pattern — it costs
Gemini tokens and reads intake messages, so it runs only when triggered):

```
GET /api/cron/lsa-lead-reply-dryrun?customerId=<googleAdsCustomerId>&days=30&limit=50
GET /api/cron/lsa-lead-reply-dryrun?list=true     # names active linked LSA clients + ids
```

Every message lead is accounted for: `take + decline + skip + notJudged == messageLeads`
(`accountingBalances` in the response), so nothing is silently dropped.

## Key files

- [`src/lib/lsa-lead-reply.ts`](../src/lib/lsa-lead-reply.ts) — pure decision logic + the
  dry-run runner. No Google writes.
- [`src/lib/lsa-lead-reply.test.ts`](../src/lib/lsa-lead-reply.test.ts) — unit tests for
  `decideReply` / `parseReplyClassification` / `replyTextFor` (incl. localization).
- [`src/app/api/cron/lsa-lead-reply-dryrun/route.ts`](../src/app/api/cron/lsa-lead-reply-dryrun/route.ts)
  — the grader endpoint.
- [`src/lib/queries-lsa-replies.ts`](../src/lib/queries-lsa-replies.ts) /
  [`src/app/lsa/replies/page.tsx`](../src/app/lsa/replies/page.tsx) — the review page.
- `src/components/lsa-client-admin-card.tsx` — the intake-policy editor.
- Schema: `lsa_lead_replies` (migration `0075`), `lsa_clients.intake_policy`
  (migration `0076`).

## Open / deferred

- The live sender via `AppendLeadConversation`, behind a per-firm enable flag.
- Per-firm reply copy (firm name, phone, tone) — currently generic but safe to send to
  anyone.
- Auto-grading decisions against ground truth (intake labels, "Outside Practice Area"
  tags, signed cases).
- Rolling intake policies out to all active LSA firms (each must be written and saved in
  the UI).
