import type { Metadata } from "next";
import Link from "next/link";
import { ArrowLeft, MessageSquare } from "lucide-react";
import { buttonClasses } from "@/components/ui/button";
import { SectionCard } from "@/components/ui/section-card";
import { Badge, type BadgeVariant } from "@/components/ui/badge";
import { getLsaReplyGroups, type LsaReplyGroup } from "@/lib/queries-lsa-replies";
import type { LsaLeadReply } from "@/lib/db/schema";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "LSA message replies",
};

const DATE_FMT = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

function fmtDate(d: Date | null): string {
  if (!d) return "—";
  return DATE_FMT.format(d);
}

function ActionBadge({ action }: { action: string | null }) {
  const map: Record<string, { variant: BadgeVariant; label: string }> = {
    take: { variant: "green", label: "Take" },
    decline: { variant: "red", label: "Decline" },
    skip: { variant: "slate", label: "Skip" },
  };
  const m = action ? map[action] : undefined;
  if (!m) return <Badge variant="amber">Not judged</Badge>;
  return <Badge variant={m.variant}>{m.label}</Badge>;
}

function StatusBadge({ status }: { status: string }) {
  const map: Record<string, { variant: BadgeVariant; label: string }> = {
    proposed: { variant: "outline", label: "Proposed" },
    sent: { variant: "blue", label: "Sent" },
    failed: { variant: "red", label: "Send failed" },
    skipped: { variant: "slate", label: "Skipped" },
  };
  const m = map[status] ?? { variant: "outline" as BadgeVariant, label: status };
  return (
    <Badge variant={m.variant} size="sm">
      {m.label}
    </Badge>
  );
}

function ReplyRow({ r }: { r: LsaLeadReply }) {
  const replyText = r.sentReply ?? r.proposedReply;
  return (
    <div className="space-y-3 rounded-lg border border-border/60 bg-card p-4">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <ActionBadge action={r.action} />
        <span className="text-xs text-muted-foreground">{fmtDate(r.leadCreatedAt)}</span>
        {r.classification && (
          <span className="text-xs text-muted-foreground">· {r.classification}</span>
        )}
        {r.requestedService && (
          <span className="text-xs text-muted-foreground">· {r.requestedService}</span>
        )}
        {r.leadCharged === true && (
          <span className="text-xs text-muted-foreground">· charged</span>
        )}
        <span className="ml-auto">
          <StatusBadge status={r.status} />
        </span>
      </div>

      <div>
        <div className="mb-1 text-[11px] uppercase tracking-wide text-muted-foreground">
          Their message
        </div>
        <p className="whitespace-pre-wrap text-sm text-foreground">
          {r.evidenceExcerpt || "—"}
        </p>
      </div>

      <div>
        <div className="mb-1 text-[11px] uppercase tracking-wide text-muted-foreground">
          {r.status === "sent" ? "Replied" : "Would reply"}
        </div>
        {replyText ? (
          <p className="rounded-md border border-border/50 bg-muted/50 p-2.5 text-sm text-foreground">
            {replyText}
          </p>
        ) : (
          <p className="text-sm italic text-muted-foreground">
            {r.notJudgedReason
              ? `No reply — not judged (${r.notJudgedReason}).`
              : "No reply — left for a human."}
          </p>
        )}
      </div>

      {r.modelReasoning && <p className="text-xs text-muted-foreground">{r.modelReasoning}</p>}
      {r.sendError && <p className="text-xs text-red-600 dark:text-red-400">{r.sendError}</p>}
    </div>
  );
}

function GroupCard({ group }: { group: LsaReplyGroup }) {
  const { counts } = group;
  return (
    <SectionCard
      icon={<MessageSquare className="h-4 w-4" />}
      eyebrow="LSA"
      title={group.clientName}
      actions={
        <div className="flex items-center gap-1.5">
          <Badge variant="green" size="sm">
            {counts.take} take
          </Badge>
          <Badge variant="red" size="sm">
            {counts.decline} decline
          </Badge>
          <Badge variant="slate" size="sm">
            {counts.skip} skip
          </Badge>
          {counts.other > 0 && (
            <Badge variant="amber" size="sm">
              {counts.other} other
            </Badge>
          )}
        </div>
      }
    >
      <div className="space-y-3">
        {group.rows.map((r) => (
          <ReplyRow key={r.id} r={r} />
        ))}
      </div>
    </SectionCard>
  );
}

export default async function LsaRepliesPage() {
  const groups = await getLsaReplyGroups();

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h1 className="text-2xl font-semibold tracking-tight">Message replies</h1>
          <p className="max-w-2xl text-sm text-muted-foreground">
            What the auto-reply decided for each LSA message lead — whether to{" "}
            <span className="font-medium text-foreground">take</span> it (we&apos;ll call
            ASAP), <span className="font-medium text-foreground">decline</span> it (out of
            scope or spam, so Google reads it as a bad lead), or{" "}
            <span className="font-medium text-foreground">skip</span> it (left for a human) —
            with the reply it would send.
          </p>
        </div>
        <Link href="/lsa" className={buttonClasses("outline")}>
          <ArrowLeft className="mr-1.5 h-4 w-4" />
          LSA report
        </Link>
      </div>

      <div className="rounded-lg border border-amber-500/30 bg-amber-500/[0.07] px-4 py-2.5 text-sm text-amber-800 dark:text-amber-300">
        These are <span className="font-semibold">proposed</span> — nothing is sent to the
        customer yet. Rows flip to <span className="font-semibold">Sent</span> once the
        reply goes live.
      </div>

      {groups.length === 0 ? (
        <SectionCard icon={<MessageSquare className="h-4 w-4" />} title="No decisions yet">
          <p className="text-sm text-muted-foreground">
            No message leads have been graded yet. Run the reply dry run for an account and
            its decisions will show up here.
          </p>
        </SectionCard>
      ) : (
        <div className="space-y-6">
          {groups.map((g) => (
            <GroupCard key={g.clientId} group={g} />
          ))}
        </div>
      )}
    </div>
  );
}
