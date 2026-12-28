import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";

// drizzle/0038 + lib/windowExtension.ts: a person's extension of ONE order's
// return window, as explicit data with its author. Real SQL, real migrations.

vi.mock("server-only", () => ({}));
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

const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;
const decision = { orderId: "6801234567890", orderName: "314741", returnsUntil: "2027-01-21", reason: "waiting for restock", approvedBy: "santi" };

async function violated(statement: Promise<unknown>): Promise<string> {
  try {
    await statement;
  } catch (error: any) {
    return String(error?.constraint ?? error?.message);
  }
  return "(no violation)";
}

describe("return_window_extensions", () => {
  beforeAll(() => env.ready);
  beforeEach(() => env.reset());
  const cap = async () => (await import("@/lib/server/identity")).systemTarget("test");

  it("dry run writes nothing; --write records the decision with its author", async () => {
    const { recordWindowExtension, readWindowExtension } = await import("@/lib/windowExtension");
    expect(await recordWindowExtension(await cap(), decision, { write: false, replace: false })).toEqual({ ok: true, written: false, previous: null });
    expect(await q(`SELECT * FROM return_window_extensions`)).toEqual([]);
    expect(await recordWindowExtension(await cap(), decision, { write: true, replace: false })).toEqual({ ok: true, written: true, previous: null });
    expect(await readWindowExtension(decision.orderId)).toMatchObject({ returnsUntil: "2027-01-21", approvedBy: "santi", reason: "waiting for restock" });
  });

  it("refuses a second decision unless it says it replaces the first", async () => {
    const { recordWindowExtension, readWindowExtension } = await import("@/lib/windowExtension");
    await recordWindowExtension(await cap(), decision, { write: true, replace: false });
    const again = await recordWindowExtension(await cap(), { ...decision, returnsUntil: "2027-02-01" }, { write: true, replace: false });
    expect(again.ok).toBe(false);
    expect((await readWindowExtension(decision.orderId))?.returnsUntil).toBe("2027-01-21");
    const replaced = await recordWindowExtension(await cap(), { ...decision, returnsUntil: "2027-02-01", approvedBy: "bosco" }, { write: true, replace: true });
    expect(replaced).toMatchObject({ ok: true, written: true, previous: { returnsUntil: "2027-01-21" } });
    expect(await readWindowExtension(decision.orderId)).toMatchObject({ returnsUntil: "2027-02-01", approvedBy: "bosco" });
  });

  it("refuses an invalid decision before touching the table", async () => {
    const { recordWindowExtension } = await import("@/lib/windowExtension");
    for (const bad of [{ returnsUntil: "2027-02-30" }, { returnsUntil: "21/01/2027" }, { reason: " " }, { approvedBy: "" }, { orderId: "#314741" }]) {
      expect((await recordWindowExtension(await cap(), { ...decision, ...bad }, { write: true, replace: true })).ok).toBe(false);
    }
    expect(await q(`SELECT * FROM return_window_extensions`)).toEqual([]);
  });

  it("the table itself refuses a row without an author, reason or numeric id", async () => {
    const insert = (id: string, reason: string, by: string) =>
      q(`INSERT INTO return_window_extensions (order_id, order_name, returns_until, reason, approved_by) VALUES ($1, 'x', '2027-01-21', $2, $3)`, [id, reason, by]);
    expect(await violated(insert("12a", "r", "s"))).toBe("return_window_extensions_order_id_digits");
    expect(await violated(insert("12", " ", "s"))).toBe("return_window_extensions_reason_present");
    expect(await violated(insert("12", "r", ""))).toBe("return_window_extensions_approved_by_present");
  });
});
