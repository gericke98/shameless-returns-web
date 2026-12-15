import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Plan 2026-12-14, C4: the two operator scripts read Amphora through the
// complete reader. Smoke tests: page-2 evidence reaches the output, and an
// incomplete read refuses with exit 1. Everything external is mocked: axios
// (the listing), fetch (tickets/get), neon (our orders table). Fixtures are
// synthetic.

vi.mock("server-only", () => ({}));
vi.mock("dotenv/config", () => ({}));

const LIST = "https://api.amphora.test/prod-integrations-api/Shameless/returns";
const world = vi.hoisted(() => ({
  pages: [] as any[][],
  pageFails: null as number | null,
  listCalls: 0,
  fetches: [] as Array<{ url: string; method: string; body: any }>,
  orders: [] as Array<{ id: string; shipping_country: string; locator: string | null }>,
}));

vi.mock("axios", async (importOriginal) => {
  const actual = (await importOriginal<any>()).default;
  return {
    default: {
      ...actual,
      request: async (config: any) => {
        world.listCalls += 1;
        const n = config.url === LIST ? 1 : Number(new URL(config.url).searchParams.get("page"));
        if (world.pageFails === n) throw Object.assign(new Error("Request failed with status code 503"), { response: { status: 503 } });
        return { data: { return_orders: world.pages[n - 1], next_url: n < world.pages.length ? `${LIST}?page=${n + 1}` : null } };
      },
    },
  };
});
vi.mock("@neondatabase/serverless", () => ({
  neon: () => async () => world.orders,
}));

const record = (n: string, over: Record<string, unknown> = {}) => ({
  id: `RET 17900000000000000${n}`,
  order_id: `SHP ${n}00`,
  external_id: `${n}00`,
  name: `#9${n}00`,
  internal_status: "PENDING",
  carrier: null,
  carrier_number: null,
  carrier_url: null,
  time: "2026-12-01T09:00:00",
  time_approved: null,
  time_received: null,
  time_processed: null,
  time_carrier_delivered: null,
  items: [{ sku: "SKU", product_id: null, quantity: "1", quantity_received: "0" }],
  shipping_address: "Street 1",
  shipping_address_city: "Lyon",
  shipping_address_country_code: "FR",
  shipping_address_zip: "69001",
  shipping_address_name: "A",
  ...over,
});

let out: string[] = [];
let err: string[] = [];
beforeEach(() => {
  vi.resetModules();
  world.pages = [];
  world.pageFails = null;
  world.listCalls = 0;
  world.fetches = [];
  world.orders = [];
  out = [];
  err = [];
  process.exitCode = undefined;
  // Stubbed, not assigned: the suite runs in one process, and a DATABASE_URL
  // left behind here broke tests/neonDriverShape.test.ts in every later run.
  vi.stubEnv("AMPHORA_API_KEY", "amphora-key");
  vi.stubEnv("AMPHORA_TENANT_ID", "Shameless");
  vi.stubEnv("AMPHORA_COMPANY_API_URL", "https://api.amphora.test/prod-integrations-api");
  vi.stubEnv("DATABASE_URL", "postgres://synthetic/none");
  vi.spyOn(console, "log").mockImplementation((...a) => void out.push(a.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...a) => void err.push(a.join(" ")));
  vi.stubGlobal("fetch", async (url: string, init: any) => {
    world.fetches.push({ url, method: init?.method ?? "GET", body: init?.body ? JSON.parse(init.body) : null });
    return { ok: true, json: async () => ({ tickets: [] }), text: async () => "" };
  });
});
const argv = process.argv;
afterEach(() => {
  process.argv = argv;
  process.exitCode = undefined;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("watch-amphora-carriers", () => {
  it("reports a stranded return that is only on page 2", async () => {
    process.argv = ["node", "watch", "--stale-hours", "1"];
    world.pages = [[record("1", { carrier: "UPS", carrier_number: "1Z" })], [record("2")]];
    world.orders = [
      { id: "100", shipping_country: "France", locator: "L" },
      { id: "200", shipping_country: "France", locator: null },
    ];

    await (await import("../scripts/watch-amphora-carriers")).done;

    expect(world.listCalls).toBe(2);
    expect(out.join("\n")).toContain("2 page(s), 2 return(s)");
    expect(out.join("\n")).toContain("Our returns: 2 · with a carrier: 1 · stranded: 1");
    expect(out.join("\n")).toContain("#9200");
    // The script's own "needs a human" signal, raised by the page-2 return.
    expect(out.join("\n")).toContain("1 return(s) approved with no carrier past 1h");
    expect(process.exitCode).toBe(1);
  });

  it("an incomplete listing refuses with exit 1 and reports nothing", async () => {
    process.argv = ["node", "watch"];
    world.pages = [[record("1")], [record("2")]];
    world.pageFails = 2;

    await (await import("../scripts/watch-amphora-carriers")).done;

    expect(process.exitCode).toBe(1);
    expect(err.join("\n")).toMatch(/Amphora listing unreadable — nothing reported: GET \/returns page 2/);
    expect(out.join("\n")).not.toContain("#9100");
    expect(world.fetches).toEqual([]);
  });
});

describe("amphora-request-pickup (read-only until F-C)", () => {
  it("without --dry-run it refuses before any read", async () => {
    process.argv = ["node", "pickup", "--date", "jueves 6 de agosto", "#9200"];
    world.pages = [[record("2")]];

    await (await import("../scripts/amphora-request-pickup")).done;

    expect(process.exitCode).toBe(1);
    expect(err.join("\n")).toMatch(/Refused: this script is read-only until follow-up F-C/);
    expect(world.listCalls).toBe(0);
    expect(world.fetches).toEqual([]);
  });

  it("--dry-run finds a return that is only on page 2, and sends no ticket write", async () => {
    process.argv = ["node", "pickup", "--dry-run", "--date", "jueves 6 de agosto", "#9200"];
    world.pages = [[record("1")], [record("2")]];

    await (await import("../scripts/amphora-request-pickup")).done;

    expect(process.exitCode ?? 0).toBe(0);
    expect(world.listCalls).toBe(2);
    expect(out.join("\n")).toContain("#9200  →  WOULD tickets/create (not sent: read-only until F-C)");
    expect(world.fetches.map((f) => f.url)).toEqual(["https://api.amphora.test/prod-integrations-api/Shameless/tickets/get"]);
  });

  it("--dry-run on an incomplete listing refuses with exit 1", async () => {
    process.argv = ["node", "pickup", "--dry-run", "--date", "jueves 6 de agosto", "#9200"];
    world.pages = [[record("1")], [record("2")]];
    world.pageFails = 2;

    await (await import("../scripts/amphora-request-pickup")).done;

    expect(process.exitCode).toBe(1);
    expect(err.join("\n")).toMatch(/Amphora listing unreadable — nothing printed: GET \/returns page 2/);
    expect(world.fetches).toEqual([]);
  });
});
