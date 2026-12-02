"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Card, CardContent } from "@/components/ui/card";
import { AdminSelect } from "@/components/leads/admin-select";
import { Input } from "@/components/ui/form";
import {
  AD_GROUP_FIELDS,
  AD_GROUP_FIELD_TYPES,
  CAMPAIGN_FIELDS,
  CAMPAIGN_TYPES,
  describeMatch,
  fieldAppliesTo,
  type EnforceableField,
  type Expected,
  type MatchRule,
  type Standard,
} from "@/lib/ads-standards";
import { enumLabel } from "@/lib/google-ads-format";
import { cn } from "@/lib/utils";
import { fetchJson } from "@/lib/fetch-json";
import {
  suggestionToExpected,
  type SuggestedRule,
  type SuggestedStandard,
} from "@/lib/ads-standards-suggest";

// Standards editor (/ads/standards). A standard reads as "<campaign type>
// campaigns must have: …": pick the type, then set each setting to "Don't
// check" or the value it must be. The name is derived from what it applies
// to; a "name contains" match is offered only as an exception (e.g. Brand
// campaigns), and the more specific standard wins in the Audit.

const btn = "rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-muted/50 disabled:opacity-50";
const btnPrimary = "rounded-md bg-brand px-3 py-1.5 text-sm font-medium text-brand-foreground disabled:opacity-50";

const NOT_CHECKED = "";
const typeLabel = (t: string) => enumLabel(t);

// Select value <-> stored expected value. Booleans travel as "true"/"false".
function toSelectValue(v: string | boolean | undefined): string {
  return v === undefined ? NOT_CHECKED : String(v);
}

function campaignFieldValue(f: EnforceableField, raw: string): string | boolean {
  return f.type === "bool" ? raw === "true" : raw;
}

function valueLabel(f: EnforceableField, v: string | boolean): string {
  if (typeof v === "boolean") return v ? (f.boolLabels?.[0] ?? "Yes") : (f.boolLabels?.[1] ?? "No");
  return f.options?.find((o) => o.value === v)?.label ?? enumLabel(v);
}

const appliesTo = fieldAppliesTo;

// Plain-language list of what a standard checks, for its card.
function ruleSummary(s: Standard): string[] {
  const out: string[] = [];
  for (const f of CAMPAIGN_FIELDS) {
    const v = s.campaignExpected[f.key];
    if (v !== undefined) out.push(`${f.label}: ${valueLabel(f, v)}`);
  }
  for (const f of AD_GROUP_FIELDS) {
    const v = s.adGroupExpected[f.key];
    if (v === undefined) continue;
    out.push(f.type === "check" ? f.label : `${f.label}: ${f.options?.find((o) => o.value === v)?.label ?? String(v)}`);
  }
  return out;
}

function sameMatch(a: MatchRule, b: MatchRule): boolean {
  return (
    (a.channelType ?? "") === (b.channelType ?? "") &&
    (a.nameContains ?? "").trim().toLowerCase() === (b.nameContains ?? "").trim().toLowerCase()
  );
}

type Choice = { value: string; label: string };

// One setting: "Don't check" or the value it must be. A handful of choices
// are one-click buttons; a long list (bidding strategy) is a dropdown.
function SettingRow({
  label,
  hint,
  value,
  onChange,
  choices,
}: {
  label: string;
  hint?: string;
  value: string;
  onChange: (v: string) => void;
  choices: Choice[];
}) {
  const on = value !== NOT_CHECKED;
  const all: Choice[] = [{ value: NOT_CHECKED, label: "Don't check" }, ...choices];
  return (
    <div className="flex flex-col gap-2 px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0">
        <div className={cn("text-sm", on ? "font-medium text-foreground" : "text-muted-foreground")}>{label}</div>
        {hint && <div className="text-xs text-muted-foreground">{hint}</div>}
      </div>
      {all.length <= 4 ? (
        <div role="radiogroup" aria-label={label} className="inline-flex flex-wrap gap-1 rounded-lg bg-muted p-1">
          {all.map((c) => {
            const picked = c.value === value;
            return (
              <button
                key={c.value || "none"}
                type="button"
                role="radio"
                aria-checked={picked}
                onClick={() => onChange(c.value)}
                className={cn(
                  "rounded-md px-3 py-1 text-xs font-medium transition-colors",
                  picked
                    ? c.value === NOT_CHECKED
                      ? "bg-background text-muted-foreground shadow-sm"
                      : "bg-background text-foreground shadow-sm ring-1 ring-brand/40"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {c.label}
              </button>
            );
          })}
        </div>
      ) : (
        <div className="w-full sm:w-80">
          <AdminSelect
            aria-label={label}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            className={cn(!on && "text-muted-foreground")}
          >
            {all.map((c) => (
              <option key={c.value || "none"} value={c.value}>
                {c.label}
              </option>
            ))}
          </AdminSelect>
        </div>
      )}
    </div>
  );
}

function fieldChoices(f: EnforceableField): Choice[] {
  if (f.type === "bool") {
    return [
      { value: "true", label: f.boolLabels?.[0] ?? "Yes" },
      { value: "false", label: f.boolLabels?.[1] ?? "No" },
    ];
  }
  return f.options ?? [];
}

function Section({ title, hint, children }: { title: string; hint?: string; children: React.ReactNode }) {
  return (
    <div>
      <div className="mb-1.5">
        <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{title}</div>
        {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
      </div>
      <div className="divide-y rounded-md border">{children}</div>
    </div>
  );
}

function Editor({
  standard,
  initial,
  others,
  onDone,
}: {
  standard: Standard | null;
  // Starting values for a new standard (from a suggestion).
  initial?: { channelType: string; campaignExpected: Expected };
  others: Standard[];
  onDone: () => void;
}) {
  const router = useRouter();
  const [channelType, setChannelType] = useState(
    standard ? (standard.match.channelType ?? "") : (initial?.channelType ?? "SEARCH"),
  );
  const [nameContains, setNameContains] = useState(standard?.match.nameContains ?? "");
  const [showException, setShowException] = useState(Boolean(standard?.match.nameContains));
  const [campaign, setCampaign] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      CAMPAIGN_FIELDS.map((f) => [
        f.key,
        toSelectValue((standard?.campaignExpected ?? initial?.campaignExpected)?.[f.key]),
      ]),
    ),
  );
  const [adGroup, setAdGroup] = useState<Record<string, string>>(() =>
    Object.fromEntries(AD_GROUP_FIELDS.map((f) => [f.key, toSelectValue(standard?.adGroupExpected[f.key])])),
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Only an existing any-type standard keeps an "All types" choice; new ones
  // always pick a type.
  const types = standard && !standard.match.channelType ? [...CAMPAIGN_TYPES, ""] : CAMPAIGN_TYPES;
  const adGroupsApply = AD_GROUP_FIELD_TYPES.includes(channelType);
  const settingFields = CAMPAIGN_FIELDS.filter((f) => f.group === "settings" && appliesTo(f, channelType));
  const networkFields = CAMPAIGN_FIELDS.filter((f) => f.group === "networks" && appliesTo(f, channelType));
  const aiMaxFields = CAMPAIGN_FIELDS.filter((f) => f.group === "ai_max" && appliesTo(f, channelType));

  const match: MatchRule = {
    ...(channelType ? { channelType } : {}),
    ...(showException && nameContains.trim() ? { nameContains: nameContains.trim() } : {}),
  };
  const title = describeMatch(match, typeLabel);

  // What gets saved: only checks that apply to the chosen type.
  const campaignExpected: Expected = {};
  for (const f of CAMPAIGN_FIELDS) {
    const v = campaign[f.key];
    if (v !== NOT_CHECKED && appliesTo(f, channelType)) campaignExpected[f.key] = campaignFieldValue(f, v);
  }
  const adGroupExpected: Expected = {};
  if (adGroupsApply) {
    for (const f of AD_GROUP_FIELDS) {
      const v = adGroup[f.key];
      if (v !== NOT_CHECKED) adGroupExpected[f.key] = f.type === "check" ? true : v;
    }
  }
  const checkCount = Object.keys(campaignExpected).length + Object.keys(adGroupExpected).length;
  const duplicate = others.find((o) => o.id !== standard?.id && sameMatch(o.match, match));

  async function save() {
    setSaving(true);
    setError(null);
    const body = {
      name: title,
      enabled: standard?.enabled ?? true,
      match,
      campaignExpected,
      adGroupExpected,
    };
    try {
      const res = await fetch(standard ? `/api/ads/standards/${standard.id}` : "/api/ads/standards", {
        method: standard ? "PATCH" : "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const json = (await res.json()) as { error?: string };
      if (!res.ok) throw new Error(json.error ?? "Failed to save");
      onDone();
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card>
      <CardContent className="space-y-5 p-4">
        <div>
          <div className="mb-1.5 text-xs font-medium uppercase tracking-wide text-muted-foreground">Campaign type</div>
          <div className="flex flex-wrap gap-1.5">
            {types.map((t) => (
              <button
                key={t || "any"}
                type="button"
                onClick={() => setChannelType(t)}
                aria-pressed={channelType === t}
                className={
                  channelType === t
                    ? "rounded-full border border-brand bg-brand/10 px-3 py-1 text-sm font-medium text-foreground"
                    : "rounded-full border bg-background px-3 py-1 text-sm text-muted-foreground hover:border-foreground/40 hover:text-foreground"
                }
              >
                {t ? typeLabel(t) : "All types"}
              </button>
            ))}
          </div>

          {showException ? (
            <div className="mt-3 max-w-md">
              <label className="block text-xs text-muted-foreground" htmlFor="std-name-contains">
                Only campaigns whose name contains
              </label>
              <div className="mt-1 flex items-center gap-2">
                <Input
                  id="std-name-contains"
                  value={nameContains}
                  onChange={(e) => setNameContains(e.target.value)}
                  placeholder="e.g. Brand"
                />
                <button
                  type="button"
                  onClick={() => {
                    setShowException(false);
                    setNameContains("");
                  }}
                  className="shrink-0 text-xs text-muted-foreground underline hover:text-foreground"
                >
                  Remove
                </button>
              </div>
              <p className="mt-1 text-xs text-muted-foreground">
                These rules replace the plain {channelType ? typeLabel(channelType) : ""} rules for those campaigns.
              </p>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setShowException(true)}
              className="mt-2 text-xs text-muted-foreground underline hover:text-foreground"
            >
              Different rules for some of these campaigns (e.g. Brand)?
            </button>
          )}
        </div>

        <Section title="Campaign settings">
          {settingFields.map((f) => (
            <SettingRow
              key={f.key}
              label={f.label}
              hint={f.hint}
              value={campaign[f.key]}
              onChange={(v) => setCampaign((p) => ({ ...p, [f.key]: v }))}
              choices={fieldChoices(f)}
            />
          ))}
        </Section>

        {networkFields.length > 0 && (
          <Section title="Networks">
            {networkFields.map((f) => (
              <SettingRow
                key={f.key}
                label={f.label}
                hint={f.hint}
                value={campaign[f.key]}
                onChange={(v) => setCampaign((p) => ({ ...p, [f.key]: v }))}
                choices={fieldChoices(f)}
              />
            ))}
          </Section>
        )}

        {aiMaxFields.length > 0 && (
          <Section title="AI Max">
            {aiMaxFields.map((f) => (
              <SettingRow
                key={f.key}
                label={f.label}
                hint={f.hint}
                value={campaign[f.key]}
                onChange={(v) => setCampaign((p) => ({ ...p, [f.key]: v }))}
                choices={fieldChoices(f)}
              />
            ))}
          </Section>
        )}

        {adGroupsApply && (
          <Section title="Ad groups & ads" hint="Checked across every enabled ad group in the campaign.">
            {AD_GROUP_FIELDS.map((f) => (
              <SettingRow
                key={f.key}
                label={f.label}
                hint={f.hint}
                value={adGroup[f.key]}
                onChange={(v) => setAdGroup((p) => ({ ...p, [f.key]: v }))}
                choices={f.type === "check" ? [{ value: "true", label: "Check" }] : (f.options ?? [])}
              />
            ))}
          </Section>
        )}

        {duplicate && (
          <p className="text-sm text-amber-700 dark:text-amber-400">
            {title} already have rules. Edit those instead.
          </p>
        )}
        {showException && !nameContains.trim() && (
          <p className="text-sm text-amber-700 dark:text-amber-400">Enter the text the campaign names contain, or remove it.</p>
        )}
        {error && <p className="text-sm text-red-700 dark:text-red-400">{error}</p>}

        <div className="flex flex-wrap items-center gap-2 border-t pt-4">
          <button
            onClick={save}
            disabled={saving || checkCount === 0 || Boolean(duplicate) || (showException && !nameContains.trim())}
            className={btnPrimary}
          >
            {saving ? "Saving…" : `Save rules for ${title}`}
          </button>
          <button onClick={onDone} className={btn}>
            Cancel
          </button>
          <span className="text-xs text-muted-foreground">
            {checkCount === 0 ? "Pick at least one setting to check." : `${checkCount} check${checkCount === 1 ? "" : "s"}`}
          </span>
        </div>
      </CardContent>
    </Card>
  );
}

type SuggestState =
  | { state: "idle" }
  | { state: "loading" }
  | { state: "error"; error: string }
  | {
      state: "done";
      suggestions: SuggestedStandard[];
      accountsRead: number;
      failed: Array<{ accountName: string; error: string }>;
    };

function SuggestedRuleRow({ r }: { r: SuggestedRule }) {
  const [open, setOpen] = useState(false);
  const differ = r.outliers.length;
  return (
    <li className="py-1.5">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
        <span className="text-sm">
          {r.label}: <span className="font-medium">{r.valueLabel}</span>
        </span>
        <span className="text-xs text-muted-foreground">
          {r.agree} of {r.readable} campaigns
          {differ > 0 && (
            <>
              {" · "}
              <button type="button" onClick={() => setOpen((o) => !o)} className="underline hover:text-foreground">
                {differ} differ{open ? " ▴" : " ▾"}
              </button>
            </>
          )}
        </span>
      </div>
      {open && (
        <ul className="mt-1 space-y-0.5 pl-3 text-xs text-muted-foreground">
          {r.outliers.map((o, i) => (
            <li key={i}>
              {o.accountName} — {o.campaignName}: <span className="text-foreground">{o.valueLabel}</span>
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

function Suggestions({
  state,
  standards,
  onUse,
  onEditExisting,
  onClose,
}: {
  state: SuggestState;
  standards: Standard[];
  onUse: (s: SuggestedStandard) => void;
  onEditExisting: (id: string) => void;
  onClose: () => void;
}) {
  if (state.state === "idle") return null;
  if (state.state === "loading") {
    return (
      <Card>
        <CardContent className="p-4 text-sm text-muted-foreground">
          Reading every account&apos;s campaign settings from Google Ads — this takes up to a minute…
        </CardContent>
      </Card>
    );
  }
  if (state.state === "error") {
    return <p className="text-sm text-red-700 dark:text-red-400">Couldn&apos;t build suggestions: {state.error}</p>;
  }
  return (
    <Card>
      <CardContent className="space-y-4 p-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <div className="font-medium">Suggested from your running campaigns</div>
            <p className="text-xs text-muted-foreground">
              Settings at least 75% of a type&apos;s running campaigns share, across {state.accountsRead} account
              {state.accountsRead === 1 ? "" : "s"}. The campaigns that differ are what the Audit would flag. Nothing is
              saved until you save it in the editor.
            </p>
            {state.failed.length > 0 && (
              <p className="mt-1 text-xs text-amber-700 dark:text-amber-400">
                Couldn&apos;t read {state.failed.length} account{state.failed.length === 1 ? "" : "s"}:{" "}
                {state.failed.map((f) => f.accountName).join(", ")}
              </p>
            )}
          </div>
          <button type="button" onClick={onClose} className={btn}>
            Close
          </button>
        </div>
        {state.suggestions.length === 0 && (
          <p className="text-sm text-muted-foreground">No campaign type has enough running campaigns agreeing on a setting.</p>
        )}
        {state.suggestions.map((s) => {
          const existing = s.existingStandardId ? standards.find((x) => x.id === s.existingStandardId) : null;
          return (
            <div key={s.channelType} className="rounded-md border p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <span className="font-medium">{describeMatch({ channelType: s.channelType }, typeLabel)}</span>
                  <span className="ml-2 text-xs text-muted-foreground">
                    {s.campaigns} running in {s.accounts} account{s.accounts === 1 ? "" : "s"}
                  </span>
                </div>
                {existing ? (
                  <button type="button" onClick={() => onEditExisting(existing.id)} className={btn}>
                    You have rules for these — edit them
                  </button>
                ) : (
                  <button type="button" onClick={() => onUse(s)} className={btnPrimary}>
                    Use these rules
                  </button>
                )}
              </div>
              <ul className="mt-2 divide-y">
                {s.rules.map((r) => (
                  <SuggestedRuleRow key={r.key} r={r} />
                ))}
              </ul>
            </div>
          );
        })}
      </CardContent>
    </Card>
  );
}

export function GoogleAdsStandardsManager({ standards }: { standards: Standard[] }) {
  const router = useRouter();
  const [editing, setEditing] = useState<
    Standard | "new" | { suggested: { channelType: string; campaignExpected: Expected } } | null
  >(null);
  const [suggest, setSuggest] = useState<SuggestState>({ state: "idle" });

  async function loadSuggestions() {
    setSuggest({ state: "loading" });
    try {
      const json = await fetchJson<{
        suggestions: SuggestedStandard[];
        accountsRead: number;
        failed: Array<{ accountName: string; error: string }>;
      }>("/api/ads/standards/suggest");
      setSuggest({ state: "done", ...json });
    } catch (e) {
      setSuggest({ state: "error", error: e instanceof Error ? e.message : String(e) });
    }
  }
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function request(s: Standard, init: RequestInit) {
    setBusyId(s.id);
    setError(null);
    try {
      const res = await fetch(`/api/ads/standards/${s.id}`, init);
      if (!res.ok) {
        const json = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(json.error ?? "Request failed");
      }
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId(null);
    }
  }

  function remove(s: Standard) {
    if (!confirm(`Delete the rules for ${s.name}?`)) return;
    void request(s, { method: "DELETE" });
  }

  function setEnabled(s: Standard, enabled: boolean) {
    const { name, match, campaignExpected, adGroupExpected } = s;
    void request(s, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name, enabled, match, campaignExpected, adGroupExpected }),
    });
  }

  if (editing) {
    const isSuggested = typeof editing === "object" && "suggested" in editing;
    return (
      <Editor
        standard={editing === "new" || isSuggested ? null : editing}
        initial={isSuggested ? editing.suggested : undefined}
        others={standards}
        onDone={() => setEditing(null)}
      />
    );
  }

  // Plain type rules first, each followed by its name exceptions.
  const sorted = [...standards].sort((a, b) => {
    const ta = CAMPAIGN_TYPES.indexOf(a.match.channelType ?? "");
    const tb = CAMPAIGN_TYPES.indexOf(b.match.channelType ?? "");
    const ra = ta === -1 ? CAMPAIGN_TYPES.length : ta;
    const rb = tb === -1 ? CAMPAIGN_TYPES.length : tb;
    if (ra !== rb) return ra - rb;
    return Number(Boolean(a.match.nameContains)) - Number(Boolean(b.match.nameContains));
  });

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap justify-end gap-2">
        <button onClick={() => void loadSuggestions()} disabled={suggest.state === "loading"} className={btn}>
          {suggest.state === "loading" ? "Reading your campaigns…" : "Suggest rules from my campaigns"}
        </button>
        <button onClick={() => setEditing("new")} className={btnPrimary}>
          Add rules
        </button>
      </div>
      {error && <p className="text-sm text-red-700 dark:text-red-400">{error}</p>}
      <Suggestions
        state={suggest}
        standards={standards}
        onUse={(s) => setEditing({ suggested: { channelType: s.channelType, campaignExpected: suggestionToExpected(s) } })}
        onEditExisting={(id) => {
          const existing = standards.find((x) => x.id === id);
          if (existing) setEditing(existing);
        }}
        onClose={() => setSuggest({ state: "idle" })}
      />

      {sorted.length === 0 ? (
        <Card>
          <CardContent className="p-8 text-center text-sm text-muted-foreground">
            No rules yet. Start with your Search campaigns — e.g. bidding Maximize conversions, Display Network off, every
            ad group has an active ad. The Audit then flags any live campaign that doesn&apos;t match.
          </CardContent>
        </Card>
      ) : (
        sorted.map((s) => {
          const title = describeMatch(s.match, typeLabel);
          const rules = ruleSummary(s);
          return (
            <Card key={s.id} className={cn(s.match.nameContains && "ml-4 sm:ml-8", !s.enabled && "opacity-60")}>
              <CardContent className="flex flex-col gap-3 p-4 sm:flex-row sm:items-start sm:justify-between">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="font-medium">{title}</span>
                    {s.match.nameContains && (
                      <span className="text-xs text-muted-foreground">exception — replaces the plain rules</span>
                    )}
                    {!s.enabled && <span className="text-xs text-muted-foreground">· off</span>}
                  </div>
                  <ul className="mt-1.5 flex flex-wrap gap-1.5">
                    {rules.map((r) => (
                      <li key={r} className="rounded-md bg-muted px-2 py-0.5 text-xs text-foreground">
                        {r}
                      </li>
                    ))}
                    {rules.length === 0 && <li className="text-xs text-muted-foreground">No checks set</li>}
                  </ul>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <button onClick={() => setEditing(s)} disabled={busyId === s.id} className={btn}>
                    Edit
                  </button>
                  <button onClick={() => setEnabled(s, !s.enabled)} disabled={busyId === s.id} className={btn}>
                    {s.enabled ? "Turn off" : "Turn on"}
                  </button>
                  <button
                    onClick={() => remove(s)}
                    disabled={busyId === s.id}
                    className={cn(btn, "text-red-700 dark:text-red-400")}
                  >
                    Delete
                  </button>
                </div>
              </CardContent>
            </Card>
          );
        })
      )}
    </div>
  );
}
