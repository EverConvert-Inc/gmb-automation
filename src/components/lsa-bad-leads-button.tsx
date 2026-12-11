"use client";

import { useState } from "react";
import { Download } from "lucide-react";
import { Button } from "@/components/ui/button";
import { BAD_LEAD_COLUMNS, DEFAULT_BAD_LEAD_COLUMNS } from "@/lib/lsa-bad-leads-columns";

type Status =
  | { kind: "idle" }
  | { kind: "working" }
  | { kind: "done"; total: number; inFile: number; failed: string }
  | { kind: "error"; message: string };

// "Bad leads for Google": pick the columns, then download every LSA call and
// message tagged "Bad Lead" in CallRail for the page's date range, each with
// its confirmed Google lead ID. Google's columns are ticked by default.
export function LsaBadLeadsButton({ from, to }: { from: string; to: string }) {
  const [open, setOpen] = useState(false);
  const [columns, setColumns] = useState<Set<string>>(new Set(DEFAULT_BAD_LEAD_COLUMNS));
  const [onlyWithLeadId, setOnlyWithLeadId] = useState(false);
  const [status, setStatus] = useState<Status>({ kind: "idle" });

  const toggle = (key: string) =>
    setColumns((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  async function download() {
    setStatus({ kind: "working" });
    try {
      const keys = BAD_LEAD_COLUMNS.filter((c) => columns.has(c.key)).map((c) => c.key);
      const res = await fetch(`/api/lsa/bad-leads?from=${from}&to=${to}&columns=${keys.join(",")}${onlyWithLeadId ? "&only_with_lead_id=1" : ""}`);
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error ?? `HTTP ${res.status}`);
      }
      const href = URL.createObjectURL(await res.blob());
      const a = document.createElement("a");
      a.href = href;
      a.download = `lsa-bad-leads-${from}-to-${to}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(href);
      setStatus({
        kind: "done",
        total: Number(res.headers.get("x-bad-leads") ?? 0),
        inFile: Number(res.headers.get("x-bad-leads-in-file") ?? 0),
        failed: decodeURIComponent(res.headers.get("x-bad-leads-failed-clients") ?? ""),
      });
      setOpen(false);
    } catch (err) {
      setStatus({ kind: "error", message: (err as Error).message });
    }
  }

  const busy = status.kind === "working";
  const group = (g: "google" | "internal") =>
    BAD_LEAD_COLUMNS.filter((c) => c.group === g).map((c) => (
      <label key={c.key} className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={columns.has(c.key)} onChange={() => toggle(c.key)} />
        {c.label}
      </label>
    ));

  return (
    <div className="relative flex flex-col items-end gap-1">
      <Button
        type="button"
        variant="outline"
        onClick={() => setOpen((o) => !o)}
        disabled={busy}
        title={`Calls and messages tagged "Bad Lead" in CallRail (${from} → ${to}), with their Google lead ID`}
      >
        <Download className="mr-2 h-4 w-4" />
        {busy ? "Preparing…" : "Bad leads for Google"}
      </Button>
      {open && (
        <div className="absolute right-0 top-full z-20 mt-2 w-72 rounded-lg border bg-card p-4 shadow-lg">
          <div className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">For Google</div>
          <div className="mt-2 flex flex-col gap-1.5">{group("google")}</div>
          <div className="mt-4 text-[10px] font-medium uppercase tracking-wider text-muted-foreground">Internal only</div>
          <div className="mt-2 flex flex-col gap-1.5">{group("internal")}</div>
          <label className="mt-4 flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-0.5" checked={onlyWithLeadId} onChange={(e) => setOnlyWithLeadId(e.target.checked)} />
            Only rows with a Google lead ID
          </label>
          <Button type="button" className="mt-4 w-full" onClick={download} disabled={busy || columns.size === 0}>
            {busy ? "Preparing…" : "Download CSV"}
          </Button>
        </div>
      )}
      {status.kind === "done" && (
        <p className="text-xs text-muted-foreground">
          {status.inFile} row{status.inFile === 1 ? "" : "s"} in the file ({status.total} tagged Bad Lead).
        </p>
      )}
      {status.kind === "done" && status.failed && (
        <p className="max-w-xs text-right text-xs text-red-700 dark:text-red-400">
          Couldn&apos;t read {status.failed} — their bad leads are missing from the file.
        </p>
      )}
      {status.kind === "error" && <p className="max-w-xs text-right text-xs text-red-700 dark:text-red-400">{status.message}</p>}
    </div>
  );
}
