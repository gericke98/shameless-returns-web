import { randomUUID } from "node:crypto";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sys } from "./support/verified";
import { settlementDatabase } from "./support/settlementDb";

// scripts/cancel-stray-submission.ts's flags (lib/operator/strayCommand.ts):
// --list is read-only and takes neither --order nor --write; --order is a dry
// run unless --write; --write needs --barrier; --by and --evidence are never
// defaulted. Every refusal exits 1 and writes nothing.

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return { ...actual, cache: (fn: unknown) => fn };
});
const env = settlementDatabase();
vi.mock("@/db/drizzle", async () =>
  (await import("./support/drizzleMock")).drizzleModule(
    await (() => ({ default: env.db, transact: (s: any) => env.transact(s), readQuery: (s: any) => env.readQuery(s) }))()
  )
);

const q = async (sql: string, params: any[] = []) => (await env.pg.query<any>(sql, params)).rows;
const ORDER = "13586298732870";
const reads = { shopify: 0, amphora: 0 };
const providers = {
  orderReturns: async () => {
    reads.shopify += 1;
    return { ok: true as const, orderCreatedAt: new Date("2026-11-20T09:00:00Z"), returns: [] };
  },
  amphoraReturnsSince: async () => {
    reads.amphora += 1;
    return { ok: true as const, records: [], pages: 1, createdAfter: "2026-11-19T09:00:00" };
  },
};
const run = async (...argv: string[]) => (await import("@/lib/operator/strayCommand")).runStrayCommand(argv, { job: sys, providers });

async function seedStray() {
  await q(`INSERT INTO orders (id, order_number) VALUES ($1, '#313359')`, [ORDER]);
  await q(`INSERT INTO productsorder (id, order_id, line_item, product_id, title, variant_title, variant_id, price, quantity, changed)
           VALUES (1, $1, 'li', 'p', 't', 'M', 'v', '50.00', 1, true)`, [ORDER]);
  const id = randomUUID();
  await q(
    `INSERT INTO return_submissions (id, order_id, state, tender, return_method, return_leg_cents, outbound_leg_cents,
       charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents, stripe_charge_cents, waived_cents,
       owed_cents, residual_cents, accepted_at)
     VALUES ($1, $2, 'accepted', 'refund', 'SELF', 0, 0, 0, 5000, 0, 5000, 0, 0, 5000, 0, now())`,
    [id, ORDER]
  );
  await q(
    `INSERT INTO submission_lines (submission_id, productsorder_id, shopify_line_item_id, quantity, action, returned_cents,
       replacement_cents, pay_cents, stripe_funded_cents, fulfillment_line_item_id, carried_cents)
     VALUES ($1, 1, 'gid://shopify/LineItem/1', 1, 'DEVOLUCIÓN', 5000, 0, 5000, 0, 'gid://shopify/FulfillmentLineItem/1', 5000)`,
    [id]
  );
  return id;
}
const stateOf = async (id: string) => (await q(`SELECT state FROM return_submissions WHERE id = $1`, [id]))[0].state;

beforeAll(async () => {
  await env.ready;
});
beforeEach(async () => {
  await env.reset();
  reads.shopify = 0;
  reads.amphora = 0;
});

describe("cancel-stray-submission flags", () => {
  it.each([
    [["--list", "--write"], /--list is read-only/],
    [["--list", "--order", ORDER], /--list is read-only/],
    [[], /name --list, or --order <id>/],
    [["--order"], /--order/],
    [["--order", ORDER, "--evidence", "why"], /--by/],
    [["--order", ORDER, "--by", "santi"], /--evidence/],
    [["--order", ORDER, "--by", "santi", "--evidence", "why", "--write"], /--barrier/],
    [["--order", ORDER, "--by", "santi", "--evidence", "why", "--yes"], /Unknown option '--yes'/],
    [["--order", ORDER, "extra"], /Unexpected argument 'extra'/],
  ])("%j is refused (exit 1) and reads nothing", async (argv, reason) => {
    const id = await seedStray();
    const out = await run(...argv);
    expect(out.exitCode).toBe(1);
    expect(out.lines.join("\n")).toMatch(reason);
    expect(await stateOf(id)).toBe("accepted");
    expect(reads).toEqual({ shopify: 0, amphora: 0 });
  });

  it("--list reads and prints the census, writes nothing, exit 0", async () => {
    const id = await seedStray();
    const out = await run("--list");
    expect(out.exitCode).toBe(0);
    expect(out.lines[0]).toBe(`submission ${id} — order #313359 (id ${ORDER})`);
    expect(out.lines.at(-1)).toBe("1 accepted submission(s) without their return identity: 1 eligible, 0 refused.");
    expect(await stateOf(id)).toBe("accepted");
  });

  it("--order without --write is the dry run; with --write and --barrier it cancels; again, it says so", async () => {
    const id = await seedStray();
    const base = ["--order", ORDER, "--by", "santi", "--evidence", "#313359 stray"];
    const dry = await run(...base);
    expect(dry.exitCode).toBe(0);
    expect(dry.lines.at(-1)).toMatch(/^DRY: nothing written/);
    expect(await stateOf(id)).toBe("accepted");

    const done = await run(...base, "--write", "--barrier", "paused 09:00Z by santi; drained");
    expect(done).toEqual({ exitCode: 0, lines: [`cancelled 1 stray(s) of order ${ORDER}: ${id} — 1 alert(s) queued`] });
    expect(await stateOf(id)).toBe("cancelled");

    const again = await run(...base, "--write", "--barrier", "paused 09:00Z by santi; drained");
    expect(again).toEqual({ exitCode: 0, lines: [`already cancelled by santi: #313359 stray (submission ${id})`] });
  });
});
