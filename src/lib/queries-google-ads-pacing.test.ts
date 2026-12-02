import { describe, expect, it, vi } from "vitest";
vi.mock("./db/client", () => ({ db: {} }));
import { pacingRow, pacingTotals, statusFromPacing } from "./queries-google-ads-pacing";

const judged = (avg: number, budget: number) =>
  ({ judged: true, days: 5, from: "2026-12-06", avgDailySpend: avg, dailyBudget: budget, ratio: avg / budget }) as const;

const base = { clientId: "c", name: "Acme", asOf: "2026-12-10", daysInMonth: 31, daysElapsed: 10 };

describe("pacingRow", () => {
  it("projects month-to-date spend plus the current run-rate, not MTD/elapsed", () => {
    // $200/day for 5 days, then cut to $100 and spending $100/day: MTD $1,500.
    const r = pacingRow({ ...base, dailyBudget: 100, spend: 1500, read: judged(100, 100) });
    expect(r.pace).toBe(1);
    expect(r.status).toBe("on_track");
    expect(r.projected).toBe(1500 + 100 * 21);
    expect(r.monthlyBudget).toBe(3100);
    expect(r.vsBudget).toBe(500);
    expect(r.neededPerDay).toBeCloseTo((3100 - 1500) / 21, 6);
  });

  it("isn't judged while settling after a budget change", () => {
    const r = pacingRow({ ...base, dailyBudget: 100, spend: 1500, read: { judged: false, reason: "too_few_days", days: 1 } });
    expect(r).toMatchObject({ status: "settling", pace: null, projected: null, vsBudget: null, runDays: 1 });
  });

  it("maps every unjudged reason", () => {
    expect(statusFromPacing({ judged: false, reason: "no_budget", days: 0 })).toBe("no_budget");
    expect(statusFromPacing({ judged: false, reason: "non_daily_budget", days: 0 })).toBe("non_daily");
    expect(statusFromPacing(judged(111, 100))).toBe("hot");
    expect(statusFromPacing(judged(85, 100))).toBe("cold");
  });
});

describe("pacingTotals", () => {
  it("leaves stale rows out, and pace/projected to judged accounts only", () => {
    const a = pacingRow({ ...base, clientId: "a", dailyBudget: 100, spend: 1000, read: judged(120, 100) });
    const b = pacingRow({ ...base, clientId: "b", dailyBudget: 0, spend: 900, read: { judged: false, reason: "no_budget", days: 0 } });
    const stale = { ...a, clientId: "s", status: "stale" as const, spend: 50_000 };
    const t = pacingTotals([a, b, stale]);
    expect(t.spend).toBe(1900);
    expect(t.monthlyBudget).toBe(3100);
    expect(t.pace).toBeCloseTo(1.2, 6);
    expect(t.projected).toBe(a.projected);
    expect(t.judged).toBe(1);
  });
});
