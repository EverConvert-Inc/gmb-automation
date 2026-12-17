"use client";

import { useState, type DragEvent } from "react";
import {
  ChevronRight,
  Info,
  Scale,
  FileSpreadsheet,
  Layers,
  MapPin,
  PauseCircle,
  ShieldCheck,
  Target,
  Upload,
} from "lucide-react";
import { Banner } from "@/components/ui/banner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { SectionCard } from "@/components/ui/section-card";
import { ThinkingShimmer } from "@/components/ui/thinking-shimmer";
import { decodeBuildFile, type BuildIssue, type BuildMode, type PlanAd, type PlanAdGroup, type PlanCampaign, type PlanNegative } from "@/lib/ads-build-csv";
import { locationLabel } from "@/lib/ads-build-ops";
import type { BuildCheck, BuildNote, BuildResult, GoogleIssue, PolicyGroup } from "@/lib/google-ads-build";
import { cn } from "@/lib/utils";

// Campaign builder: upload a Google Ads Editor file, see exactly what it
// builds and what Google's dry run says, then create it — paused — in one
// all-or-nothing request. Nothing is created before the confirm step.

const MAX_FILE_BYTES = 4_000_000;

type Phase =
  | { kind: "pick"; error?: string }
  | { kind: "checking"; fileName: string }
  | { kind: "checked"; fileName: string; text: string; check: BuildCheck; confirm: boolean; createError?: string; createUnknown?: boolean }
  | { kind: "creating"; fileName: string; text: string; check: BuildCheck }
  | { kind: "created"; fileName: string; check: BuildCheck; campaigns: Array<{ name: string; id: string }>; operationCount: number; notBuilt: GoogleIssue[]; toFix: GoogleIssue[] };

const INT = new Intl.NumberFormat("en-US");

const notReady = (c: BuildCheck): BuildCheck => ({ ...c, ready: false, fingerprint: null, google: null });

function money(n: number, currency: string) {
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency: currency || "USD" }).format(n);
  } catch {
    return n.toFixed(2);
  }
}

const BIDDING_LABEL: Record<PlanCampaign["bidding"], string> = {
  MAXIMIZE_CONVERSIONS: "Maximize conversions",
  MAXIMIZE_CLICKS: "Maximize clicks",
  MANUAL_CPC: "Manual CPC",
};

const GEO_LABEL = { PRESENCE: "People in the location", PRESENCE_OR_INTEREST: "People in, or interested in, the location" };

function keywordText(text: string, match: "EXACT" | "PHRASE" | "BROAD") {
  return match === "EXACT" ? `[${text}]` : match === "PHRASE" ? `"${text}"` : text;
}

function RowRef({ row }: { row: number | null }) {
  if (row === null) return null;
  return <span className="mr-1.5 font-mono text-[11px] text-muted-foreground">Row {row}</span>;
}

function IssueList({ issues }: { issues: Array<BuildIssue | (GoogleIssue & { level?: undefined })> }) {
  return (
    <ul className="mt-1 space-y-1">
      {issues.map((i, n) => (
        <li key={n} className="leading-snug">
          <RowRef row={i.row} />
          {"what" in i && i.what ? <span className="font-medium">{i.what}: </span> : null}
          {i.message}
        </li>
      ))}
    </ul>
  );
}

export function CampaignBuilder({ clientId, customerId }: { clientId: string; customerId: string }) {
  const [phase, setPhase] = useState<Phase>({ kind: "pick" });
  const [mode, setMode] = useState<BuildMode>("all");
  const [dragging, setDragging] = useState(false);

  async function readFile(file: File) {
    if (file.size > MAX_FILE_BYTES) {
      setPhase({ kind: "pick", error: `${file.name} is ${(file.size / 1e6).toFixed(1)} MB — the limit is 4 MB. Split the build into smaller files.` });
      return;
    }
    let text: string;
    try {
      text = decodeBuildFile(new Uint8Array(await file.arrayBuffer()));
    } catch (e) {
      setPhase({ kind: "pick", error: `Couldn't read ${file.name}: ${(e as Error).message}` });
      return;
    }
    await runCheck(file.name, text);
  }

  async function runCheck(fileName: string, text: string, m: BuildMode = mode) {
    setMode(m);
    setPhase({ kind: "checking", fileName });
    try {
      const res = await fetch(`/api/ads/${clientId}/new-campaigns`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "check", file: text, mode: m }),
      });
      const body = (await res.json().catch(() => ({}))) as { check?: BuildCheck; error?: string };
      if (!res.ok || !body.check) throw new Error(body.error ?? `HTTP ${res.status}`);
      setPhase({ kind: "checked", fileName, text, check: body.check, confirm: false });
    } catch (e) {
      setPhase({ kind: "pick", error: `Couldn't check ${fileName}: ${(e as Error).message}` });
    }
  }

  async function create() {
    if (phase.kind !== "checked" || !phase.check.fingerprint) return;
    const { fileName, text, check } = phase;
    setPhase({ kind: "creating", fileName, text, check });
    try {
      const res = await fetch(`/api/ads/${clientId}/new-campaigns`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "create", file: text, mode: check.mode, fingerprint: check.fingerprint, exemptions: check.exemptions }),
      });
      const body = (await res.json().catch(() => ({}))) as { result?: BuildResult; error?: string };
      const r = body.result;
      if (r?.ok) {
        setPhase({ kind: "created", fileName, check, campaigns: r.campaigns, operationCount: r.operationCount, notBuilt: r.notBuilt, toFix: r.toFix });
        return;
      }
      // After any refused create, the build must be checked again (and
      // dry-run by Google again) before Create is offered.
      setPhase({
        kind: "checked",
        fileName,
        text,
        check: notReady(r && !r.ok && r.check ? r.check : check),
        confirm: false,
        createError: (r && !r.ok ? r.error : null) ?? body.error ?? `HTTP ${res.status}`,
        createUnknown: !!(r && !r.ok && r.unknown),
      });
    } catch (e) {
      setPhase({
        kind: "checked",
        fileName,
        text,
        check: notReady(check),
        confirm: false,
        createError: `No answer from the server (${(e as Error).message}), so it's unknown whether the build was created. Check the account in Google Ads before trying again — if the campaigns are there, a second try is refused.`,
        createUnknown: true,
      });
    }
  }

  function onDrop(e: DragEvent) {
    e.preventDefault();
    setDragging(false);
    const f = e.dataTransfer.files?.[0];
    if (f) void readFile(f);
  }

  if (phase.kind === "pick" || phase.kind === "checking") {
    const busy = phase.kind === "checking";
    return (
      <SectionCard
        icon={<FileSpreadsheet className="h-4 w-4" />}
        eyebrow={`Google Ads ${customerId}`}
        title="Build campaigns from a Google Ads Editor file"
      >
        <div className="space-y-4">
          {phase.kind === "pick" && phase.error && (
            <Banner tone="error" title="Nothing was checked">
              {phase.error}
            </Banner>
          )}
          <label
            onDragOver={(e) => {
              e.preventDefault();
              if (!busy) setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={busy ? (e) => e.preventDefault() : onDrop}
            className={cn(
              "flex cursor-pointer flex-col items-center justify-center gap-3 rounded-lg border-2 border-dashed px-6 py-12 text-center transition-colors",
              dragging ? "border-brand bg-brand/5" : "border-border hover:border-brand/60 hover:bg-muted/30",
              busy && "cursor-default",
            )}
          >
            <input
              type="file"
              accept=".csv,.tsv,.txt,text/csv,text/tab-separated-values"
              className="sr-only"
              disabled={busy}
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = "";
                if (f) void readFile(f);
              }}
            />
            <div className="flex h-11 w-11 items-center justify-center rounded-full bg-brand/10 text-brand ring-1 ring-brand/20">
              <Upload className="h-5 w-5" />
            </div>
            {busy ? (
              <ThinkingShimmer
                phrases={[`Reading ${phase.fileName}…`, "Matching locations and languages in Google Ads…", "Google is dry-running the build…"]}
                stepSeconds={3}
              />
            ) : (
              <div>
                <p className="font-medium">Drop the Editor file here, or click to choose it</p>
                <p className="mt-1 text-sm text-muted-foreground">CSV or tab-separated, as Google Ads Editor imports and exports it.</p>
              </div>
            )}
          </label>
          <ModeChoice mode={mode} onChange={setMode} disabled={busy} />
          <ul className="grid gap-2 text-sm text-muted-foreground sm:grid-cols-3">
            <li className="flex items-start gap-2">
              <PauseCircle className="mt-0.5 h-4 w-4 shrink-0 text-brand" />
              Every campaign is created Paused. Nothing spends until someone enables it in Google Ads.
            </li>
            <li className="flex items-start gap-2">
              <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-brand" />
              Checked row by row, then dry-run by Google. Nothing is created until you confirm.
            </li>
            <li className="flex items-start gap-2">
              <Layers className="mt-0.5 h-4 w-4 shrink-0 text-brand" />
              New Search campaigns only — existing campaigns are never changed.
            </li>
          </ul>
        </div>
      </SectionCard>
    );
  }

  const { check } = phase;
  const account = check.account;
  const accountLabel = account ? `${account.name} (${customerId})` : customerId;
  // What won't be built: errors, plus flagged items in "clean only" mode.
  // In "everything" mode flagged items are built and listed to fix.
  const errors = check.plan.issues.filter((i) => i.level === "error" || (check.mode === "clean" && i.flag));
  const toFix = check.mode === "all" ? check.plan.issues.filter((i) => i.flag) : [];
  const warnings = check.plan.issues.filter((i) => i.level === "warning" && !i.flag);
  const currency = account?.currency ?? "USD";
  const c = check.counts;
  const usesMaxConv = check.plan.campaigns.some((x) => x.bidding === "MAXIMIZE_CONVERSIONS");

  return (
    <div className="space-y-6">
      {/* What and where */}
      <div className="flex flex-col gap-3 rounded-lg border bg-card p-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <FileSpreadsheet className="h-4 w-4 shrink-0" />
            <span className="truncate">{phase.fileName}</span>
          </div>
          <div className="mt-1 font-display text-lg font-semibold">
            Into <span className="text-brand">{accountLabel}</span>
          </div>
          <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-sm text-muted-foreground">
            <span><b className="text-foreground">{INT.format(c.campaigns)}</b> campaigns</span>
            <span><b className="text-foreground">{INT.format(c.adGroups)}</b> ad groups</span>
            <span><b className="text-foreground">{INT.format(c.keywords)}</b> keywords</span>
            <span><b className="text-foreground">{INT.format(c.negatives)}</b> negatives</span>
            <span><b className="text-foreground">{INT.format(c.ads)}</b> ads</span>
            {check.operationCount > 0 && <span>· {INT.format(check.operationCount)} items in one request</span>}
          </div>
        </div>
        {phase.kind !== "creating" && (
          <Button type="button" variant="outline" onClick={() => setPhase({ kind: "pick" })}>
            {phase.kind === "created" ? "Build another" : "Use a different file"}
          </Button>
        )}
      </div>

      {phase.kind === "checked" && (
        <ModeChoice
          mode={check.mode}
          onChange={(m) => m !== check.mode && void runCheck(phase.fileName, phase.text, m)}
          note="Switching checks the build again with Google."
        />
      )}

      {phase.kind === "created" ? (
        <Banner tone="success" title={`Created ${phase.campaigns.length} campaign${phase.campaigns.length === 1 ? "" : "s"} in ${accountLabel} — all Paused`}>
          <ul className="mt-1 space-y-0.5">
            {phase.campaigns.map((x) => (
              <li key={x.id}>
                {x.name} <span className="font-mono text-[11px] opacity-70">ID {x.id}</span>
              </li>
            ))}
          </ul>
          <p className="mt-2">
            {INT.format(phase.operationCount)} items created. Review them in Google Ads and enable each campaign when it&apos;s ready.
          </p>
        </Banner>
      ) : null}
      {phase.kind === "created" ? (
        <>
          {phase.notBuilt.length > 0 && (
            <Banner tone="warning" title={`${phase.notBuilt.length} item${phase.notBuilt.length === 1 ? " wasn't" : "s weren't"} built — add or fix in Google Ads`}>
              <IssueList issues={phase.notBuilt} />
            </Banner>
          )}
          {phase.toFix.length > 0 && (
            <Banner tone="warning" title={`${phase.toFix.length} built item${phase.toFix.length === 1 ? "" : "s"} to fix before enabling`}>
              <IssueList issues={phase.toFix} />
            </Banner>
          )}
        </>
      ) : (
        <>
          {phase.kind === "checked" && phase.createError && (
            <Banner
              tone="error"
              title={phase.createUnknown ? "Not confirmed — check Google Ads" : "Nothing was created"}
              action={
                <Button type="button" variant="outline" size="sm" onClick={() => void runCheck(phase.fileName, phase.text)}>
                  Check again
                </Button>
              }
            >
              {phase.createError}
            </Banner>
          )}
          {errors.length > 0 && (
            <Banner
              tone={check.ready ? "warning" : "error"}
              title={check.ready
                ? `${errors.length} item${errors.length === 1 ? "" : "s"} in the file won't be built — the rest will`
                : `${errors.length} problem${errors.length === 1 ? "" : "s"} in the file`}
            >
              <IssueList issues={errors} />
            </Banner>
          )}
          {check.google && !check.google.ok && (
            <Banner
              tone={check.ready ? "warning" : "error"}
              title={check.ready
                ? `Google will refuse ${check.google.issues.length} item${check.google.issues.length === 1 ? "" : "s"} — they'll be left out, everything else is built`
                : "Google's dry run failed — nothing was created"}
            >
              <IssueList issues={check.google.issues} />
            </Banner>
          )}
          {check.google?.ok && (
            <Banner tone="success" title="Google's dry run passed">
              Google checked the exact request, ads and keywords included, and would accept it
              {check.exemptions.length > 0 ? " with the policy exemptions listed below" : ""}. Nothing has been created yet.
            </Banner>
          )}
        </>
      )}
      {toFix.length > 0 && phase.kind !== "created" && (
        <Banner tone="warning" title={`${toFix.length} item${toFix.length === 1 ? "" : "s"} will be built but look wrong — fix before enabling`}>
          <IssueList issues={toFix} />
        </Banner>
      )}
      {warnings.length > 0 && phase.kind !== "created" && (
        <Banner tone="warning" title={`${warnings.length} thing${warnings.length === 1 ? "" : "s"} to look at (not blocking)`}>
          <IssueList issues={warnings} />
        </Banner>
      )}

      {check.policy.length > 0 && <PolicyCard groups={check.policy} blocked={!!check.google && !check.google.ok} />}

      {check.notes.length > 0 && phase.kind !== "created" && <NotesCard notes={check.notes} />}

      {usesMaxConv && check.goals && phase.kind !== "created" && <GoalsCard goals={check.goals} />}

      {check.plan.campaigns.map((camp) => (
        <CampaignCard key={camp.name} c={camp} check={check} currency={currency} />
      ))}

      {phase.kind !== "created" && check.plan.campaigns.length > 0 && (
        <div className="sticky bottom-4 z-10 rounded-lg border bg-card p-4 shadow-lg">
          {phase.kind === "checked" && phase.confirm ? (
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <p className="text-sm">
                Create <b>{INT.format(c.campaigns)}</b> paused campaign{c.campaigns === 1 ? "" : "s"} ({INT.format(check.operationCount)} items) in{" "}
                <b>{accountLabel}</b>? Everything Google accepts is created; the items listed above are left out for you to add in Google Ads.
              </p>
              <div className="flex shrink-0 gap-2">
                <Button type="button" variant="outline" onClick={() => setPhase({ ...phase, confirm: false })}>
                  Cancel
                </Button>
                <Button type="button" onClick={create}>
                  Yes, create paused
                </Button>
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <p className="text-sm text-muted-foreground">
                {phase.kind === "creating" ? (
                  <ThinkingShimmer>Creating the build in Google Ads…</ThinkingShimmer>
                ) : check.ready ? (
                  "Ready. Campaigns will be created Paused."
                ) : phase.kind === "checked" && phase.createError ? (
                  "Check the build again before creating it."
                ) : (
                  "Fix the problems above in the file and upload it again."
                )}
              </p>
              <Button
                type="button"
                className="shrink-0"
                disabled={!check.ready || phase.kind === "creating"}
                onClick={() => phase.kind === "checked" && setPhase({ ...phase, confirm: true, createError: undefined })}
              >
                <PauseCircle className="mr-2 h-4 w-4" />
                Create {INT.format(c.campaigns)} campaign{c.campaigns === 1 ? "" : "s"} paused
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

const MODES: Array<{ key: BuildMode; label: string; detail: string }> = [
  { key: "all", label: "Build everything Google accepts", detail: "Items that look wrong are built too and listed to fix before enabling." },
  { key: "clean", label: "Build only clean items", detail: "Items that look wrong are left out and listed to add by hand." },
];

function ModeChoice({ mode, onChange, disabled, note }: { mode: BuildMode; onChange: (m: BuildMode) => void; disabled?: boolean; note?: string }) {
  return (
    <div>
      <div role="radiogroup" aria-label="What to build" className="grid gap-2 sm:grid-cols-2">
        {MODES.map((m) => (
          <button
            key={m.key}
            type="button"
            role="radio"
            aria-checked={mode === m.key}
            disabled={disabled}
            onClick={() => onChange(m.key)}
            className={cn(
              "rounded-lg border px-4 py-3 text-left transition-colors disabled:opacity-50",
              mode === m.key ? "border-brand bg-brand/10" : "border-border bg-card hover:border-foreground/40",
            )}
          >
            <div className="text-sm font-medium">{m.label}</div>
            <div className="mt-0.5 text-xs text-muted-foreground">{m.detail}</div>
          </button>
        ))}
      </div>
      <p className="mt-2 text-xs text-muted-foreground">
        Either way, anything Google refuses is left out and listed, and every campaign is created Paused.{note ? ` ${note}` : ""}
      </p>
    </div>
  );
}

function PolicyCard({ groups, blocked }: { groups: PolicyGroup[]; blocked: boolean }) {
  const total = groups.reduce((n, g) => n + g.items.length, 0);
  return (
    <SectionCard
      icon={<Scale className="h-4 w-4" />}
      title="Google policy"
      eyebrow={`${total} item${total === 1 ? "" : "s"} Google limits`}
    >
      <div className="space-y-4 text-sm">
        <p className="text-muted-foreground">
          Google&apos;s dry run flagged these under its ad policies and allows them with an exemption request.
          {blocked
            ? " Something else in the build was rejected (above), so nothing will be sent yet."
            : " The build sends that request for each one. Google reviews them after they're created, and the status shows next to each keyword or ad in Google Ads."}
        </p>
        {groups.map((g) => (
          <div key={g.policy}>
            <div className="mb-1.5 flex items-center gap-2">
              <Badge variant="amber" size="sm">{g.policy}</Badge>
              <span className="text-xs text-muted-foreground">
                {g.items.length} item{g.items.length === 1 ? "" : "s"}
              </span>
            </div>
            <ul className="flex flex-wrap gap-1.5">
              {g.items.map((i, n) => (
                <li key={n} className="rounded border bg-background px-2 py-0.5 text-xs" title={i.campaign ?? undefined}>
                  {i.what ?? "item"}
                  {i.row !== null && <span className="ml-1 font-mono text-[10px] text-muted-foreground">row {i.row}</span>}
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </SectionCard>
  );
}

function NotesCard({ notes }: { notes: BuildNote[] }) {
  return (
    <SectionCard icon={<Info className="h-4 w-4" />} title="Worth knowing" eyebrow="Doesn't block the build">
      <ul className="space-y-3 text-sm">
        {notes.map((n, i) => (
          <li key={i}>
            <div className="font-medium">
              <RowRef row={n.row} />
              {n.title}
            </div>
            <p className="mt-0.5 text-muted-foreground">{n.detail}</p>
          </li>
        ))}
      </ul>
    </SectionCard>
  );
}

function GoalsCard({ goals }: { goals: NonNullable<BuildCheck["goals"]> }) {
  const taps = goals.filter((g) => g.taps);
  return (
    <SectionCard icon={<Target className="h-4 w-4" />} title="What Maximize conversions will bid on" eyebrow="The account's default goals">
      {goals.length === 0 ? (
        <p className="text-sm text-amber-800 dark:text-amber-400">
          No primary conversion action is in a goal the account bids on — Maximize conversions would have nothing to learn from.
        </p>
      ) : (
        <div className="space-y-3 text-sm">
          <ul className="flex flex-wrap gap-2">
            {goals.map((g) => (
              <li key={g.name}>
                <Badge variant={g.taps ? "amber" : "slate"} size="sm">
                  {g.name}
                  {g.taps ? " · tap" : ""}
                </Badge>
              </li>
            ))}
          </ul>
          {taps.length > 0 && (
            <p className="text-amber-800 dark:text-amber-400">
              {taps.map((t) => t.name).join(", ")} count{taps.length === 1 ? "s" : ""} a tap on the phone number, not a call. The new campaigns would
              learn from taps unless {taps.length === 1 ? "it's" : "they're"} made secondary in Google Ads.
            </p>
          )}
        </div>
      )}
    </SectionCard>
  );
}

function Setting({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{label}</dt>
      <dd className="mt-0.5 break-words text-sm">{children}</dd>
    </div>
  );
}

function CampaignCard({ c, check, currency }: { c: PlanCampaign; check: BuildCheck; currency: string }) {
  const [showNegatives, setShowNegatives] = useState(false);
  const resolved = check.locations[c.name] ?? [];
  const networks = [c.networks.googleSearch && "Google Search", c.networks.searchPartners && "Search Partners", c.networks.display && "Display"].filter(Boolean);
  return (
    <SectionCard
      icon={<Layers className="h-4 w-4" />}
      eyebrow={<span>Search · <RowRef row={c.row} /></span>}
      title={c.name}
      actions={
        <div className="flex items-center gap-2">
          <Badge variant="slate" size="sm">Paused</Badge>
          <span className="text-sm font-semibold tabular-nums">{money(c.budget, currency)}/day</span>
        </div>
      }
    >
      <div className="space-y-5">
        <dl className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          <Setting label="Bidding">{BIDDING_LABEL[c.bidding]}</Setting>
          <Setting label="Networks">{networks.join(" + ")}</Setting>
          <Setting label="Languages">{c.languages.map((l) => check.languages[l.toLowerCase()] ?? l).join(", ")}</Setting>
          <Setting label="Locations">
            <ul className="space-y-0.5">
              {c.locations.map((l, i) => (
                <li key={i} className="flex items-start gap-1.5">
                  <MapPin className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  <span>
                    {locationLabel(l, resolved[i] ?? null)}
                    {l.kind === "place" && resolved[i] && (
                      <span className="text-muted-foreground"> · {resolved[i]!.targetType} {resolved[i]!.id}</span>
                    )}
                  </span>
                </li>
              ))}
            </ul>
          </Setting>
          <Setting label="Who sees the ads">{GEO_LABEL[c.positiveGeo]}</Setting>
          <Setting label="Ad schedule">
            {c.schedule.length === 0
              ? "All day, every day"
              : c.schedule.map((s) => `${s.day.slice(0, 3).toLowerCase()} ${String(s.startHour).padStart(2, "0")}:${String(s.startMinute).padStart(2, "0")}–${String(s.endHour).padStart(2, "0")}:${String(s.endMinute).padStart(2, "0")}`).join(", ")}
          </Setting>
          <Setting label="Final URL suffix">{c.finalUrlSuffix ? <code className="text-xs">{c.finalUrlSuffix}</code> : "—"}</Setting>
          <Setting label="Automation">AI Max off · auto-created text off · final URL expansion off</Setting>
        </dl>

        {c.negatives.length > 0 && (
          <div className="rounded-md border">
            <button
              type="button"
              onClick={() => setShowNegatives((v) => !v)}
              className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm font-medium hover:bg-muted/40"
              aria-expanded={showNegatives}
            >
              <ChevronRight className={cn("h-4 w-4 transition-transform", showNegatives && "rotate-90")} />
              {INT.format(c.negatives.length)} campaign negative keywords
            </button>
            {showNegatives && <NegativeList negatives={c.negatives} />}
          </div>
        )}

        <div className="overflow-hidden rounded-md border">
          {c.adGroups.map((g) => (
            <AdGroupRow key={g.name} g={g} />
          ))}
          {c.adGroups.length === 0 && <p className="px-3 py-2 text-sm text-muted-foreground">No ad groups.</p>}
        </div>
      </div>
    </SectionCard>
  );
}

function NegativeList({ negatives }: { negatives: PlanNegative[] }) {
  return (
    <ul className="max-h-72 columns-1 gap-6 overflow-y-auto border-t px-3 py-2 text-xs sm:columns-2 lg:columns-3">
      {negatives.map((n) => (
        <li key={`${n.match}:${n.text}`} className="break-inside-avoid py-0.5 font-mono">
          {keywordText(n.text, n.match)}
        </li>
      ))}
    </ul>
  );
}

function AdGroupRow({ g }: { g: PlanAdGroup }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="border-b last:border-b-0">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-3 px-3 py-2.5 text-left text-sm hover:bg-muted/40"
        aria-expanded={open}
      >
        <ChevronRight className={cn("h-4 w-4 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")} />
        <span className="min-w-[12rem] flex-1 font-medium">{g.name}</span>
        {g.status === "PAUSED" && <Badge variant="slate" size="sm">Paused</Badge>}
        <span className="w-24 text-right tabular-nums text-muted-foreground">{INT.format(g.keywords.length)} keywords</span>
        <span className="w-14 text-right tabular-nums text-muted-foreground">{INT.format(g.ads.length)} ad{g.ads.length === 1 ? "" : "s"}</span>
      </button>
      {open && (
        <div className="space-y-4 border-t bg-muted/20 px-4 py-3 sm:pl-10">
          <div>
            <div className="mb-1.5 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Keywords</div>
            <ul className="flex flex-wrap gap-1.5">
              {g.keywords.map((k) => (
                <li key={`${k.match}:${k.text}`} className="rounded border bg-background px-2 py-0.5 font-mono text-xs">
                  {keywordText(k.text, k.match)}
                  {k.status === "PAUSED" && <span className="ml-1 text-muted-foreground">(paused)</span>}
                </li>
              ))}
            </ul>
          </div>
          {g.negatives.length > 0 && (
            <div>
              <div className="mb-1.5 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Ad group negatives</div>
              <NegativeList negatives={g.negatives} />
            </div>
          )}
          {g.ads.map((a, i) => (
            <AdPreview key={i} a={a} />
          ))}
        </div>
      )}
    </div>
  );
}

function AdPreview({ a }: { a: PlanAd }) {
  let display = a.finalUrl;
  try {
    display = [new URL(a.finalUrl).hostname.replace(/^www\./, ""), a.path1, a.path2].filter(Boolean).join("/");
  } catch {
    /* shown as written */
  }
  return (
    <div className="rounded-md border bg-background p-3">
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <span className="font-medium text-foreground">Responsive search ad</span>
        <RowRef row={a.row} />
        {a.status === "PAUSED" && <Badge variant="slate" size="sm">Paused</Badge>}
      </div>
      <div className="mt-1 text-xs text-emerald-700 dark:text-emerald-400">{display}</div>
      <div className="mt-0.5 truncate text-[11px] text-muted-foreground">{a.finalUrl}</div>
      <div className="mt-3 grid gap-4 md:grid-cols-2">
        <div>
          <div className="mb-1 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
            Headlines ({a.headlines.length})
          </div>
          <ol className="space-y-0.5 text-sm">
            {a.headlines.map((h) => (
              <li key={h.text} className="flex items-baseline justify-between gap-2">
                <span className="text-blue-800 dark:text-blue-300">{h.text}</span>
                <span className="flex shrink-0 items-center gap-1.5">
                  {h.pin && <Badge variant="indigo" size="sm">Pinned {h.pin}</Badge>}
                  <span className="w-6 text-right text-[11px] tabular-nums text-muted-foreground">{h.text.length}</span>
                </span>
              </li>
            ))}
          </ol>
        </div>
        <div>
          <div className="mb-1 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
            Descriptions ({a.descriptions.length})
          </div>
          <ol className="space-y-1.5 text-sm">
            {a.descriptions.map((d) => (
              <li key={d.text} className="flex items-baseline justify-between gap-2">
                <span>{d.text}</span>
                <span className="flex shrink-0 items-center gap-1.5">
                  {d.pin && <Badge variant="indigo" size="sm">Pinned {d.pin}</Badge>}
                  <span className="w-6 text-right text-[11px] tabular-nums text-muted-foreground">{d.text.length}</span>
                </span>
              </li>
            ))}
          </ol>
        </div>
      </div>
    </div>
  );
}

