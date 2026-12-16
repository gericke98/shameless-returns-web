import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Plan 2026-12-14, C4, and plan 2026-12-16-f4-merge-main D7-A: the pickup
// report reads Amphora through the one paged reader and names every target by
// a stable id — the return by its Amphora id, the ticket by the return's own
// Amphora order id and the ticket's own id. Smoke tests: page-2 evidence
// reaches the output, an incomplete read refuses with exit 1, an ambiguous
// ticket is refused, nothing is ever written. Everything external is mocked:
// axios (the listing and tickets/get). Fixtures are synthetic.

vi.mock("server-only", () => ({}));

const LIST = "https://api.amphora.test/prod-integrations-api/Shameless/returns";
const TICKETS = "https://api.amphora.test/prod-integrations-api/Shameless/tickets/get";
const world = vi.hoisted(() => ({
  /** Pages of the by-id read, and of the full listing (the stranded count). */
  idPages: [] as any[][],
  allPages: [] as any[][],
  pageFails: null as { read: "ids" | "all"; page: number } | null,
  listCalls: 0,
  /** Open and closed tickets per Amphora order id. */
  tickets: {} as Record<string, any[]>,
  ticketReads: [] as any[],
  writes: [] as string[],
}));

vi.mock("axios", async (importOriginal) => {
  const actual = (await importOriginal<any>()).default;
  return {
    default: {
      ...actual,
      request: async (config: any) => {
        if (config.method === "POST") {
          if (config.url !== TICKETS) {
            world.writes.push(config.url);
            throw new Error("no write may be sent");
          }
          world.ticketReads.push(config.data);
          return { data: { tickets: world.tickets[config.data.entity_id] ?? [] } };
        }
        world.listCalls += 1;
        const url = new URL(config.url);
        const read: "ids" | "all" = config.params ? (config.params.ids ? "ids" : "all") : (url.searchParams.get("read") as "ids" | "all");
        const n = config.url === LIST ? 1 : Number(url.searchParams.get("page"));
        if (world.pageFails?.read === read && world.pageFails.page === n) {
          throw Object.assign(new Error("Request failed with status code 503"), { response: { status: 503 } });
        }
        const pages = read === "ids" ? world.idPages : world.allPages;
        return { data: { return_orders: pages[n - 1], next_url: n < pages.length ? `${LIST}?read=${read}&page=${n + 1}` : null } };
      },
    },
  };
});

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
  world.idPages = [];
  world.allPages = [];
  world.pageFails = null;
  world.listCalls = 0;
  world.tickets = {};
  world.ticketReads = [];
  world.writes = [];
  out = [];
  err = [];
  process.exitCode = undefined;
  vi.stubEnv("AMPHORA_API_KEY", "amphora-key");
  vi.stubEnv("AMPHORA_TENANT_ID", "Shameless");
  vi.stubEnv("AMPHORA_COMPANY_API_URL", "https://api.amphora.test/prod-integrations-api");
  vi.spyOn(console, "log").mockImplementation((...a) => void out.push(a.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...a) => void err.push(a.join(" ")));
});
const argv = process.argv;
afterEach(() => {
  process.argv = argv;
  process.exitCode = undefined;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const RET2 = "RET 179000000000000002";
const run = async (...args: string[]) => {
  process.argv = ["node", "pickup", ...args];
  await (await import("../scripts/amphora-request-pickup")).done;
};

describe("amphora-request-pickup (read-only until F-C, stable ids — D7-A)", () => {
  it("without --dry-run it refuses before any read", async () => {
    world.idPages = [[record("2")]];
    await run("--date", "jueves 6 de agosto", RET2);
    expect(process.exitCode).toBe(1);
    expect(err.join("\n")).toMatch(/Refused: this script is read-only until follow-up F-C/);
    expect(world.listCalls).toBe(0);
    expect(world.ticketReads).toEqual([]);
  });

  it("--dry-run reads the return BY ITS ID (found on page 2), the tickets of ITS order id, and sends no write", async () => {
    world.idPages = [[], [record("2")]];
    world.allPages = [[record("1")], [record("2")]];
    await run("--dry-run", "--date", "jueves 6 de agosto", RET2);

    expect(process.exitCode ?? 0).toBe(0);
    expect(world.listCalls).toBe(4);
    expect(world.ticketReads).toEqual([{ entity_id: "SHP 200" }]);
    expect(out.join("\n")).toContain(`${RET2} (#9200, order SHP 200)  →  WOULD tickets/create (not sent: read-only until F-C)  (new thread on that order)`);
    expect(world.writes).toEqual([]);
  });

  it("one open pickup ticket on the order is replied to BY ITS ID; two are ambiguous and refused for that return", async () => {
    world.idPages = [[record("2"), record("3")]];
    world.allPages = [[record("2"), record("3")]];
    world.tickets = {
      "SHP 200": [
        { subcategory: "order chn_ret", is_closed: false, gap: "order SHP 200 web", zendesk_id: "77" },
        { subcategory: "order chn_ret", is_closed: true, gap: "order SHP 200 old" },
      ],
      "SHP 300": [
        { subcategory: "order chn_ret", is_closed: false, gap: "order SHP 300 a" },
        { subcategory: "order chn_ret", is_closed: false, gap: "order SHP 300 b" },
      ],
    };
    await run("--dry-run", "--date", "jueves 6 de agosto", RET2, "RET 179000000000000003");

    const text = out.join("\n");
    expect(text).toContain(`${RET2} (#9200, order SHP 200)  →  WOULD tickets/add_message (not sent: read-only until F-C)  (ticket id "order SHP 200 web", zendesk 77)`);
    expect(text).toContain("RET 179000000000000003: 2 open pickup tickets on order SHP 300 (order SHP 300 a, order SHP 300 b) — ambiguous, skipped");
    expect(text).not.toContain("RET 179000000000000003 (");
    expect(world.writes).toEqual([]);
  });

  it("an id Amphora does not list is reported and skipped — no name or position fallback", async () => {
    world.idPages = [[]];
    world.allPages = [[record("2")]];
    await run("--dry-run", "--date", "jueves 6 de agosto", "RET 179000000000000009");
    expect(out.join("\n")).toContain("RET 179000000000000009: Amphora lists no return with this id — skipped");
    expect(world.ticketReads).toEqual([]);
  });

  it("--dry-run on an incomplete read refuses with exit 1 and prints nothing", async () => {
    world.idPages = [[record("1")], [record("2")]];
    world.pageFails = { read: "ids", page: 2 };
    await run("--dry-run", "--date", "jueves 6 de agosto", RET2);

    expect(process.exitCode).toBe(1);
    expect(err.join("\n")).toMatch(/Amphora listing unreadable — nothing printed: GET \/returns page 2: http 503 .*\[amphora-request-pickup, tenant Shameless\]/);
    expect(world.ticketReads).toEqual([]);
  });
});
