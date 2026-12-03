import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { seedSubmission } from "./support/settlementSeed";
import { line } from "./support/planFixtures";
import { vid } from "./support/verified";

// F4-4a (Codex F10) on the real SQL: the webhook/sync writer writes the PARCEL
// that stores the Amphora id, in the order's transaction, under R3-5. Delayed
// carrier assignment reaches the registration the lifecycle reads; our own
// Correos label is never replaced by Amphora's carrier (R3-4).

vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));
const env = settlementDatabase();
vi.mock("@/db/drizzle", async () =>
  (await import("./support/drizzleMock")).drizzleModule({
    get default() {
      return env.db;
    },
    transact: (s: any[]) => env.transact(s),
    readQuery: (s: any) => env.readQuery(s),
  } as any)
);
vi.mock("axios", () => ({ default: { post: async () => ({ status: 200 }) } }));
vi.mock("@/lib/server/opsAlert", () => ({ alertOps: async () => {} }));
process.env.POSTMARK_SERVER_TOKEN = "pm";

const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;

beforeAll(async () => {
  await env.ready;
});
beforeEach(async () => {
  await env.reset();
  await q(`DELETE FROM orders`);
  await q(`INSERT INTO orders (id, order_number, email, shipping_name, return_method) VALUES ('100', '#100', 'c@x.es', 'C', 'AMPHORA')`);
});

const order = { id: "100", orderNumber: "#100", email: "c@x.es", shippingName: "C", returnMethod: "AMPHORA", returnStatus: null, locator: null } as any;
const apply = async (payload: Record<string, unknown>) =>
  (await import("@/lib/server/amphoraStatusSync")).applyReturnStatus(vid("100"), { ...order }, payload as any);

describe("applyReturnStatus writes the parcel (Codex F10)", () => {
  it("a carrier assigned later reaches the registration, in the same write as the order", async () => {
    const s = await seedSubmission(env.pg as any, { lines: [line(1)], parcel: { received: "none", method: "AMPHORA" } });
    await apply({ id: `RET ${s.registrationId}`, internal_status: "APROVED", carrier: "UPS", carrier_number: "1Z9", carrier_url: "https://ups/1Z9" });
    expect(await q(`SELECT status, locator, carrier, carrier_url FROM parcel_registrations WHERE id = $1`, [s.registrationId])).toEqual([
      { status: "APROVED", locator: "1Z9", carrier: "UPS", carrier_url: "https://ups/1Z9" },
    ]);
    expect(await q(`SELECT return_status, locator FROM orders WHERE id = '100'`)).toEqual([{ return_status: "APROVED", locator: "1Z9" }]);
  });

  it("our own Correos label is kept: Amphora's carrier for the same parcel fills nothing, the status still moves", async () => {
    const s = await seedSubmission(env.pg as any, { lines: [line(1)], parcel: { received: "none", method: "CORREOS" } });
    await q(`UPDATE parcel_registrations SET locator = 'PQ1', carrier = 'CORREOS' WHERE id = $1`, [s.registrationId]);
    await apply({ id: `RET ${s.registrationId}`, internal_status: "TRAVELLING", carrier: "CEX", carrier_number: "CEX9", carrier_url: "https://cex" });
    expect(await q(`SELECT status, locator, carrier, carrier_url FROM parcel_registrations WHERE id = $1`, [s.registrationId])).toEqual([
      { status: "TRAVELLING", locator: "PQ1", carrier: "CORREOS", carrier_url: null },
    ]);
  });

  it("verify F10: a carrier assigned later at an UNCHANGED status still reaches the parcel (decided from the parcel's own state)", async () => {
    const s = await seedSubmission(env.pg as any, { lines: [line(1)], parcel: { received: "none", method: "AMPHORA" } });
    await q(`UPDATE parcel_registrations SET status = 'APROVED' WHERE id = $1`, [s.registrationId]);
    await q(`UPDATE orders SET return_status = 'APROVED' WHERE id = '100'`);
    const out = await (await import("@/lib/server/amphoraStatusSync")).applyReturnStatus(
      vid("100"),
      { ...order, returnStatus: "APROVED" },
      { id: `RET ${s.registrationId}`, internal_status: "APROVED", carrier: "UPS", carrier_number: "1Z9", carrier_url: "https://ups/1Z9" } as any
    );
    expect(out.changed).toBe(true);
    expect(await q(`SELECT status, locator, carrier, carrier_url FROM parcel_registrations WHERE id = $1`, [s.registrationId])).toEqual([
      { status: "APROVED", locator: "1Z9", carrier: "UPS", carrier_url: "https://ups/1Z9" },
    ]);
  });

  it("verify F10: nothing new for the parcel or the order → no write, no change", async () => {
    const s = await seedSubmission(env.pg as any, { lines: [line(1)], parcel: { received: "none", method: "AMPHORA" } });
    await q(`UPDATE parcel_registrations SET status = 'APROVED', locator = '1Z9', carrier = 'UPS' WHERE id = $1`, [s.registrationId]);
    const out = await (await import("@/lib/server/amphoraStatusSync")).applyReturnStatus(
      vid("100"),
      { ...order, returnStatus: "APROVED", locator: "1Z9" },
      { id: `RET ${s.registrationId}`, internal_status: "APROVED", carrier: "UPS", carrier_number: "1Z9" } as any
    );
    expect(out.changed).toBe(false);
  });
});
