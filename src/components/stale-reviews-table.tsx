import Link from "next/link";
import { badgeClasses, type BadgeColour } from "@/components/ui/badge";
import type { StaleReviewRow } from "@/lib/queries";
import { formatRelativeDate } from "@/lib/utils";

// Same deterministic per-client palette as the takedowns table above it on
// this page, so a given client reads the same colour in both sections.
const CLIENT_PALETTE: BadgeColour[] = ["green", "amber", "rose", "sky", "teal", "violet", "indigo", "orange"];

function clientColor(slug: string): BadgeColour {
  let hash = 0;
  for (let i = 0; i < slug.length; i++) hash = (hash * 31 + slug.charCodeAt(i)) >>> 0;
  return CLIENT_PALETTE[hash % CLIENT_PALETTE.length];
}

function daysSince(date: Date | null): number | null {
  if (!date) return null;
  return Math.floor((Date.now() - date.getTime()) / 86_400_000);
}

export function StaleReviewsTable({ rows }: { rows: StaleReviewRow[] }) {
  if (rows.length === 0) {
    return (
      <div className="rounded-md border bg-muted/10 px-6 py-12 text-center">
        <p className="text-sm font-medium">Every tracked location is getting reviews.</p>
        <p className="mt-1 text-xs text-muted-foreground">
          A location lands here once its Business Profile hasn&apos;t picked up
          a new review in over a week, and clears on its own the next time one
          comes in. Locations with no reviews at all aren&apos;t flagged here.
        </p>
      </div>
    );
  }

  return (
    <div className="overflow-hidden rounded-md border">
      <table className="w-full text-sm">
        <thead className="border-b bg-muted/40 text-left text-xs uppercase tracking-wide text-muted-foreground">
          <tr>
            <th className="px-3 py-2 font-medium">Client / Location</th>
            <th className="px-3 py-2 font-medium">Last review</th>
            <th className="px-3 py-2 font-medium">Flagged</th>
            <th className="px-3 py-2 font-medium text-right">Total reviews</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const gap = daysSince(r.lastReviewAt);
            return (
              <tr key={r.locationId} className="border-b align-top last:border-0">
                <td className="px-3 py-3">
                  <Link
                    href={`/clients/${r.clientSlug}`}
                    className={badgeClasses(
                      clientColor(r.clientSlug),
                      "default",
                      "max-w-[16ch] truncate rounded-full border border-transparent hover:opacity-80",
                    )}
                    title={r.clientName}
                  >
                    {r.clientName}
                  </Link>
                  <div className="mt-1 text-xs text-muted-foreground">
                    {r.mapsUrl ? (
                      <a href={r.mapsUrl} target="_blank" rel="noreferrer" className="hover:underline">
                        {r.locationName}
                      </a>
                    ) : (
                      r.locationName
                    )}
                  </div>
                </td>
                <td className="px-3 py-3">
                  <div className="font-medium text-red-600">
                    {gap === null ? "No reviews" : `${gap}d ago`}
                  </div>
                  <div className="mt-0.5 text-xs text-muted-foreground">
                    {r.lastReviewAt ? r.lastReviewAt.toISOString().slice(0, 10) : "—"}
                  </div>
                </td>
                <td className="px-3 py-3 text-xs text-muted-foreground">
                  {formatRelativeDate(r.flaggedAt)}
                </td>
                <td className="px-3 py-3 text-right tabular-nums">{r.reviewCount}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
