// Columns of the "Bad leads for Google" file, safe to import in the browser
// (the button's picker). "google" ones are what Google needs to find a lead
// and are ticked by default; "internal" ones are for our own review only.
export const BAD_LEAD_COLUMNS = [
  { key: "client", label: "Client", group: "google" },
  { key: "account", label: "Google Ads account ID", group: "google" },
  { key: "lead_id", label: "Lead ID", group: "google" },
  { key: "lead_time", label: "Lead date & time", group: "google" },
  { key: "type", label: "Type", group: "google" },
  { key: "charged", label: "Charged", group: "google" },
  { key: "status", label: "Lead status", group: "internal" },
  { key: "feedback", label: "Feedback already sent", group: "internal" },
  { key: "tags", label: "CallRail tags", group: "internal" },
  { key: "callrail_time", label: "CallRail date & time", group: "internal" },
  { key: "tracker", label: "CallRail tracker", group: "internal" },
  { key: "caller", label: "Caller number", group: "internal" },
  { key: "duration", label: "Call length (sec)", group: "internal" },
  { key: "callrail_id", label: "CallRail ID", group: "internal" },
  { key: "match", label: "How it was matched", group: "internal" },
] as const;

export type BadLeadColumnKey = (typeof BAD_LEAD_COLUMNS)[number]["key"];
export const DEFAULT_BAD_LEAD_COLUMNS: BadLeadColumnKey[] = BAD_LEAD_COLUMNS.filter((c) => c.group === "google").map((c) => c.key);
