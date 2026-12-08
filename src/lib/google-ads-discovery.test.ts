import { beforeEach, describe, expect, it, vi } from "vitest";

// Two managers and one direct account, as a connected login can see them:
// the EverConvert MCC (111) holds A and B; another firm's manager (222)
// holds C (and A too); D (333) is opened directly. A request only works when
// sent through the account itself or a manager that holds it — as in Google.
const tree: Record<string, { name: string; manager: boolean; children?: Array<[string, string]> }> = {
  "1110000000": { name: "EverConvert MCC", manager: true, children: [["4440000000", "Acct A"], ["5550000000", "Acct B"]] },
  "2220000000": { name: "Other Firm MCC", manager: true, children: [["6660000000", "Acct C"], ["4440000000", "Acct A"]] },
  "3330000000": { name: "Acct D", manager: false },
};

vi.mock("google-ads-api", () => {
  class GoogleAdsApi {
    async listAccessibleCustomers() {
      return { resource_names: Object.keys(tree).map((id) => `customers/${id}`) };
    }
    Customer({ customer_id, login_customer_id }: { customer_id: string; login_customer_id?: string }) {
      return {
        query: async (gaql: string) => {
          const via = tree[login_customer_id ?? ""];
          const allowed = login_customer_id === customer_id || via?.children?.some(([c]) => c === customer_id);
          if (!allowed) throw new Error("USER_PERMISSION_DENIED");
          const node = tree[customer_id];
          if (gaql.includes("FROM customer_client")) {
            return (node.children ?? []).map(([id, name]) => ({ customer_client: { id, descriptive_name: name, manager: false } }));
          }
          return [{ customer: { id: customer_id, descriptive_name: node.name, manager: node.manager } }];
        },
      };
    }
  }
  return { GoogleAdsApi, enums: {} };
});

beforeEach(() => {
  process.env.GOOGLE_ADS_DEVELOPER_TOKEN = "t";
  process.env.GOOGLE_ADS_OAUTH_CLIENT_ID = "c";
  process.env.GOOGLE_ADS_OAUTH_CLIENT_SECRET = "s";
  process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID = "111-000-0000";
});

describe("discoverGoogleAdsCustomers", () => {
  it("lists accounts under any manager, each with the manager to go through", async () => {
    const { discoverGoogleAdsCustomers } = await import("./google-ads");
    const list = await discoverGoogleAdsCustomers("rt");
    const by = Object.fromEntries(list.map((c) => [c.id, c]));
    expect(Object.keys(by).sort()).toEqual(["3330000000", "4440000000", "5550000000", "6660000000"]);
    // Under the EverConvert MCC: unchanged (null), even when another manager also holds it.
    expect(by["4440000000"]).toMatchObject({ name: "Acct A", managerId: null, managerName: null });
    expect(by["5550000000"]).toMatchObject({ managerId: null });
    // Another firm's manager: listed, by name, through that manager.
    expect(by["6660000000"]).toMatchObject({ name: "Acct C", managerId: "2220000000", managerName: "Other Firm MCC" });
    // Opened directly: through itself, named.
    expect(by["3330000000"]).toMatchObject({ name: "Acct D", managerId: "3330000000", managerName: null });
  });
});

describe("managerForPick", () => {
  it("returns the stored manager for the picked account, null for EverConvert or unknown", async () => {
    const { managerForPick } = await import("./google-ads");
    const list = [
      { id: "6660000000", name: "C", managerId: "2220000000" },
      { id: "4440000000", name: "A", managerId: null },
      { id: "9990000000", name: "Old cache" },
    ];
    expect(managerForPick(list, "666-000-0000")).toBe("2220000000");
    expect(managerForPick(list, "4440000000")).toBeNull();
    expect(managerForPick(list, "9990000000")).toBeNull();
    expect(managerForPick(list, "1234567890")).toBeNull();
    expect(managerForPick(null, "6660000000")).toBeNull();
    expect(managerForPick(list, null)).toBeNull();
  });
});
