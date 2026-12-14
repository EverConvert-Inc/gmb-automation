import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { lsaClients, oauthCredentials } from "@/lib/db/schema";
import { decryptString } from "@/lib/crypto";
import { getCustomer } from "@/lib/google-ads";

export const runtime = "nodejs";
export const maxDuration = 300;

function checkCronAuth(req: Request): boolean {
  const expected = process.env.CRON_SECRET;
  if (!expected) return false;
  return req.headers.get("authorization") === `Bearer ${expected}`;
}

function describeError(err: unknown): string {
  const errors = (err as { errors?: Array<{ message?: string }> })?.errors;
  if (Array.isArray(errors) && errors.length) return errors.map((e) => e?.message ?? "").join(" | ");
  return err instanceof Error ? err.message : String(err);
}

// Temporary read-only diagnostic (CRON_SECRET, not in vercel.json): for the
// LSA accounts in ?customers=, every lead created between ?from and ?to as
// Google holds it (charged, credit state, type) and the account's daily cost
// per campaign, so a dispute list can be checked lead by lead. No DB writes.
// Delete once the November dispute numbers are confirmed.
export async function GET(req: Request) {
  if (!checkCronAuth(req)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const url = new URL(req.url);
  const customers = (url.searchParams.get("customers") ?? "").split(",").map((s) => s.replace(/\D/g, "")).filter(Boolean);
  const from = url.searchParams.get("from") ?? "";
  const to = url.searchParams.get("to") ?? "";
  if (!customers.length || !/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
    return NextResponse.json({ error: "customers, from, to required" }, { status: 400 });
  }

  const accounts = [];
  for (const customerId of customers) {
    const clients = await db.select().from(lsaClients).where(eq(lsaClients.googleAdsCustomerId, customerId));
    const client = clients.find((c) => c.googleAdsOauthTokenId) ?? clients[0];
    const base = {
      customerId,
      clients: clients.map((c) => ({ name: c.name, isActive: c.isActive, loginCustomerId: c.loginCustomerId })),
    };
    if (!client?.googleAdsOauthTokenId) {
      accounts.push({ ...base, error: "no lsa_clients row with a Google connection for this customer id" });
      continue;
    }
    try {
      const cred = await db.query.oauthCredentials.findFirst({ where: eq(oauthCredentials.id, client.googleAdsOauthTokenId) });
      if (!cred) throw new Error("oauth credential row missing");
      const customer = getCustomer(decryptString(cred.refreshTokenEncrypted), customerId, client.loginCustomerId ?? undefined);
      const info = await customer.query(`SELECT customer.id, customer.descriptive_name, customer.time_zone, customer.currency_code FROM customer`);
      if (url.searchParams.get("billing") === "1") {
        // Billing read: which payments setup the account is on and, where it is
        // invoiced monthly, Google's own invoices, to compare with reported cost.
        const billing: Record<string, unknown> = {};
        try {
          const setups = await customer.query(`
            SELECT billing_setup.resource_name, billing_setup.id, billing_setup.status,
              billing_setup.payments_account, billing_setup.payments_account_info.payments_account_name,
              billing_setup.payments_account_info.payments_profile_name, billing_setup.start_date_time, billing_setup.end_date_time
            FROM billing_setup`);
          billing.setups = setups.map((r) => r.billing_setup);
          const invoices: unknown[] = [];
          for (const r of setups) {
            const name = r.billing_setup?.resource_name;
            if (!name) continue;
            for (const [year, month] of [["2026", "OCTOBER"], ["2026", "NOVEMBER"], ["2026", "DECEMBER"]] as const) {
              try {
                const res = await customer.invoices.listInvoices({
                  customer_id: customerId,
                  billing_setup: name,
                  issue_year: year,
                  issue_month: month,
                } as never);
                invoices.push({ billingSetup: name, year, month, invoices: (res as { invoices?: unknown[] }).invoices ?? [] });
              } catch (err) {
                invoices.push({ billingSetup: name, year, month, error: describeError(err) });
              }
            }
          }
          billing.invoices = invoices;
        } catch (err) {
          billing.setupError = describeError(err);
        }
        try {
          const budgets = await customer.query(`
            SELECT account_budget.id, account_budget.name, account_budget.status, account_budget.approved_start_date_time,
              account_budget.approved_end_date_time, account_budget.amount_served_micros, account_budget.total_adjustments_micros,
              account_budget.approved_spending_limit_micros
            FROM account_budget`);
          billing.accountBudgets = budgets.map((r) => r.account_budget);
        } catch (err) {
          billing.accountBudgetError = describeError(err);
        }
        accounts.push({ ...base, customer: info[0]?.customer ?? null, billing });
        continue;
      }
      const leads = await customer.query(`
        SELECT
          local_services_lead.id,
          local_services_lead.lead_type,
          local_services_lead.lead_status,
          local_services_lead.lead_charged,
          local_services_lead.lead_feedback_submitted,
          local_services_lead.creation_date_time,
          local_services_lead.category_id,
          local_services_lead.service_id,
          local_services_lead.credit_details.credit_state,
          local_services_lead.credit_details.credit_state_last_update_date_time
        FROM local_services_lead
        WHERE local_services_lead.creation_date_time BETWEEN '${from} 00:00:00' AND '${to} 23:59:59'
      `);
      const cost = await customer.query(`
        SELECT campaign.id, campaign.name, campaign.advertising_channel_type, campaign.status, segments.date, metrics.cost_micros
        FROM campaign
        WHERE segments.date BETWEEN '${from}' AND '${to}'
      `);
      accounts.push({
        ...base,
        customer: info[0]?.customer ?? null,
        leadCount: leads.length,
        leads: leads.map((r) => r.local_services_lead),
        cost: cost.map((r) => ({
          campaignId: String(r.campaign?.id ?? ""),
          name: r.campaign?.name,
          channel: r.campaign?.advertising_channel_type,
          status: r.campaign?.status,
          date: r.segments?.date,
          costMicros: String(r.metrics?.cost_micros ?? 0),
        })),
      });
    } catch (err) {
      accounts.push({ ...base, error: describeError(err) });
    }
  }
  return NextResponse.json({ from, to, accounts });
}
