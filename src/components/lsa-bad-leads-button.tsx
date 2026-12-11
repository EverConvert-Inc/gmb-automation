"use client";

import { useState } from "react";
import { Download } from "lucide-react";
import { Button } from "@/components/ui/button";

type Status =
  | { kind: "idle" }
  | { kind: "working" }
  | { kind: "done"; total: number; matched: number; failed: number }
  | { kind: "error"; message: string };

// Downloads every LSA call/message tagged "Bad Lead" in CallRail for the
// page's date range, each with its Google lead ID, as a CSV for Google.
export function LsaBadLeadsButton({ from, to }: { from: string; to: string }) {
  const [status, setStatus] = useState<Status>({ kind: "idle" });

  async function download() {
    setStatus({ kind: "working" });
    try {
      const res = await fetch(`/api/lsa/bad-leads?from=${from}&to=${to}`);
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error ?? `HTTP ${res.status}`);
      }
      const blob = await res.blob();
      const href = URL.createObjectURL(blob);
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
        matched: Number(res.headers.get("x-bad-leads-matched") ?? 0),
        failed: Number(res.headers.get("x-bad-leads-failed-clients") ?? 0),
      });
    } catch (err) {
      setStatus({ kind: "error", message: (err as Error).message });
    }
  }

  const busy = status.kind === "working";

  return (
    <div className="flex flex-col items-end gap-1">
      <Button
        type="button"
        variant="outline"
        onClick={download}
        disabled={busy}
        title={`Every call and message tagged "Bad Lead" in CallRail (${from} → ${to}), with its Google lead ID`}
      >
        <Download className="mr-2 h-4 w-4" />
        {busy ? "Preparing…" : "Bad leads for Google"}
      </Button>
      {status.kind === "done" && (
        <p className="text-xs text-muted-foreground">
          {status.total} bad lead{status.total === 1 ? "" : "s"}, {status.matched} with a Google lead ID.
        </p>
      )}
      {status.kind === "done" && status.failed > 0 && (
        <p className="max-w-xs text-right text-xs text-red-700 dark:text-red-400">
          {status.failed} client{status.failed === 1 ? "" : "s"} couldn&apos;t be read — listed at the end of the file.
        </p>
      )}
      {status.kind === "error" && (
        <p className="max-w-xs text-right text-xs text-red-700 dark:text-red-400">{status.message}</p>
      )}
    </div>
  );
}
