// Google never reports an impression share below 10%: anything under it
// comes back as the sentinel 0.0999 (confirmed live on keyword_view,
// campaign and ad_group). It is a floor, not a measurement, so it must
// render as "<10%" and never as 9.99% or 10%.
export const IMPRESSION_SHARE_FLOOR = 0.1;

export function formatImpressionShare(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  if (v < IMPRESSION_SHARE_FLOOR) return "<10%";
  return `${(v * 100).toFixed(0)}%`;
}

// Lost impression share (to rank / to budget) is the other way round: no
// 10% floor (0% and 5% are real values), but Google caps it, reporting
// anything above 90% as 0.9001. So it renders as ">90%" at the top and a
// plain percentage everywhere else.
export function formatLostImpressionShare(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  if (v > 0.9) return ">90%";
  return `${(v * 100).toFixed(0)}%`;
}
