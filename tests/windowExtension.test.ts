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
  const record = async (d: Partial<typeof decision>, opts: { write: boolean; replaces?: number }) =>
    (await import("@/lib/windowExtension")).recordWindowExtension(await cap(), { ...decision, ...d }, opts);
  const stored = async () => (await import("@/lib/windowExtension")).readWindowExtension(decision.orderId);

  it("dry run writes nothing; --write records revision 1 with its author", async () => {
    expect(await record({}, { write: false })).toEqual({ ok: true, written: false, previous: null });
    expect(await q(`SELECT * FROM return_window_extensions`)).toEqual([]);
    expect(await record({}, { write: true })).toEqual({ ok: true, written: true, previous: null });
    expect(await stored()).toMatchObject({ returnsUntil: "2027-01-21", approvedBy: "santi", reason: "waiting for restock", revision: 1 });
  });

  it("a second decision must name the revision it replaces; a stale or missing one writes nothing", async () => {
    await record({}, { write: true });
    expect((await record({ returnsUntil: "2027-02-01" }, { write: true })).ok).toBe(false);
    expect((await record({ returnsUntil: "2027-02-01" }, { write: true, replaces: 2 })).ok).toBe(false);
    expect((await stored())?.returnsUntil).toBe("2027-01-21");
    const replaced = await record({ returnsUntil: "2027-02-01", approvedBy: "bosco" }, { write: true, replaces: 1 });
    expect(replaced).toMatchObject({ ok: true, written: true, previous: { returnsUntil: "2027-01-21", revision: 1 } });
    expect(await stored()).toMatchObject({ returnsUntil: "2027-02-01", approvedBy: "bosco", revision: 2 });
    // A second person who also read revision 1 is refused, not applied on top.
    const late = await record({ returnsUntil: "2027-03-01", approvedBy: "marc" }, { write: true, replaces: 1 });
    expect(late).toMatchObject({ ok: false, previous: { revision: 2, approvedBy: "bosco" } });
    expect((await stored())?.returnsUntil).toBe("2027-02-01");
    // And --replaces on an order with nothing to replace.
    expect((await record({ orderId: "999" }, { write: true, replaces: 1 })).ok).toBe(false);
  });

  it("a row that appears between the read and the write is not overwritten", async () => {
    const { recordWindowExtension } = await import("@/lib/windowExtension");
    // Simulate the race: the first decision is written by someone else right
    // after this caller's read, by inserting it directly before the write.
    const original = env.readQuery;
    let raced = false;
    (env as any).readQuery = async (st: any) => {
      const out = await original(st);
      if (!raced) {
        raced = true;
        await q(`INSERT INTO return_window_extensions (order_id, order_name, returns_until, reason, approved_by) VALUES ($1, '314741', '2027-05-05', 'other', 'marc')`, [decision.orderId]);
      }
      return out;
    };
    try {
      const out = await recordWindowExtension(await cap(), decision, { write: true });
      expect(out).toMatchObject({ ok: false, previous: { approvedBy: "marc", returnsUntil: "2027-05-05" } });
    } finally {
      (env as any).readQuery = original;
    }
    expect((await stored())?.approvedBy).toBe("marc");
  });

  it("refuses an invalid decision before reading or writing anything", async () => {
    const reads = vi.spyOn(env, "readQuery");
    for (const bad of [{ returnsUntil: "2027-02-30" }, { returnsUntil: "21/01/2027" }, { reason: " \t\n" }, { approvedBy: "" }, { orderId: "#314741" }]) {
      expect((await record(bad, { write: true })).ok).toBe(false);
    }
    expect((await record({}, { write: true, replaces: 0 })).ok).toBe(false);
    expect(reads).not.toHaveBeenCalled();
    reads.mockRestore();
    expect(await q(`SELECT * FROM return_window_extensions`)).toEqual([]);
  });

  it("the table itself refuses a row without an author, reason or numeric id — whitespace of any kind is not text", async () => {
    const insert = (id: string, reason: string, by: string) =>
      q(`INSERT INTO return_window_extensions (order_id, order_name, returns_until, reason, approved_by) VALUES ($1, 'x', '2027-01-21', $2, $3)`, [id, reason, by]);
    expect(await violated(insert("12a", "r", "s"))).toBe("return_window_extensions_order_id_digits");
    expect(await violated(insert("12", " ", "s"))).toBe("return_window_extensions_reason_present");
    expect(await violated(insert("12", "\t\n", "s"))).toBe("return_window_extensions_reason_present");
    expect(await violated(insert("12", "r", ""))).toBe("return_window_extensions_approved_by_present");
    expect(await violated(insert("12", "r", "\n"))).toBe("return_window_extensions_approved_by_present");
  });
});
