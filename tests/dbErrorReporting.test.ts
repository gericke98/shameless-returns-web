import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DrizzleQueryError } from "drizzle-orm";
import { NeonDbError } from "@neondatabase/serverless";
import { describeError, describeErrorWithStack } from "@/lib/describeError";

// A database error leaves the process as the DRIVER's error only (Santi,
// 2026-12-01): the Postgres code and message, plus the failed query's text.
// Never the bound params (drizzle >= 0.44 puts them in DrizzleQueryError's
// message, stack and own `params`) and never Postgres's `detail` (which quotes
// key values). Checked at the three places such an error is written out:
// the action-error log line, the ops alert it queues, a cron route's log and
// alert.

const EMAIL = "maria.lopez@example.com";
const ADDRESS = "Calle Mayor 12, 3B";
const QUERY = 'update "orders" set "email" = $1, "shipping_address1" = $2 where "orders"."id" = $3';

/** What drizzle throws when Neon refuses a statement: the driver error on `cause`. */
function dbError() {
  const cause = new NeonDbError('duplicate key value violates unique constraint "orders_email_key"');
  Object.assign(cause, { code: "23505", detail: `Key (email)=(${EMAIL}) already exists.` });
  return new DrizzleQueryError(QUERY, [EMAIL, ADDRESS, "13217168851270"], cause);
}

const leaks = (text: string) => [EMAIL, ADDRESS, "already exists."].filter((s) => text.includes(s));
const shows = (text: string) => {
  expect(text).toContain("23505");
  expect(text).toContain('duplicate key value violates unique constraint "orders_email_key"');
  expect(text).toContain(QUERY);
};

describe("describeError on a database error", () => {
  it("is the driver's code and message plus the query text, never params or detail", () => {
    const raw = dbError();
    // The premise: drizzle's own text does carry the customer's data.
    expect(raw.message).toContain(EMAIL);
    expect(raw.stack).toContain(ADDRESS);

    for (const text of [describeError(raw), describeErrorWithStack(raw)]) {
      expect(leaks(text)).toEqual([]);
      shows(text);
    }
    expect(describeErrorWithStack(raw)).toMatch(/\n\s+at /);
  });

  it("describes a bare Neon error (transact / readQuery are not wrapped) by code and message", () => {
    const e = dbError().cause;
    expect(describeError(e)).toBe('Postgres 23505: duplicate key value violates unique constraint "orders_email_key"');
  });
});

// ── (a) + (b): the action factory ────────────────────────────────────────────
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return { ...actual, cache: (fn: unknown) => fn };
});
vi.mock("@/db/drizzle", async () => (await import("./support/drizzleMock")).drizzleModule({ default: {}, transact: async () => [] }));
vi.mock("@/lib/orderAccess", () => ({ currentOrderId: async () => "13217168851270" }));
vi.mock("@/lib/requireAdmin", () => ({ adminEmail: async () => null }));
const queued = vi.hoisted(() => [] as any[]);
vi.mock("@/lib/server/opsAlertOutbox", () => ({
  enqueueOpsAlert: async (alert: any) => {
    queued.push(alert);
    return true;
  },
  enqueueOpsAlerts: async (list: any[]) => {
    queued.push(...list);
    return { failed: 0 };
  },
}));
const sweep = vi.hoisted(() => ({ error: null as unknown }));
vi.mock("@/lib/server/receiptShortfallSweep", () => ({
  sweepReceiptShortfalls: async () => {
    throw sweep.error;
  },
}));

let logged: string[] = [];
beforeEach(() => {
  queued.length = 0;
  logged = [];
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    // What a log drain receives: each argument as Node would print it.
    logged.push(args.map((a) => (typeof a === "string" ? a : require("node:util").inspect(a, { depth: 5 }))).join(" "));
  });
});
afterEach(() => vi.restoreAllMocks());

describe("a database error thrown inside a server action", () => {
  it("(a) the [action-error] log line and (b) the queued ops alert carry no params", async () => {
    const { customerAction } = await import("@/lib/server/actions");
    const { z } = await import("zod");
    const action = customerAction("probe", z.strictObject({ expectedOrderId: z.string() }), async () => {
      throw dbError();
    });

    expect(await action({ expectedOrderId: "13217168851270" })).toEqual({ ok: false, reason: "failed" });

    const line = logged.find((l) => l.startsWith("[action-error]"))!;
    expect(line).toBeDefined();
    expect(leaks(line)).toEqual([]);
    shows(JSON.parse(line.slice("[action-error] ".length)).error);

    expect(queued).toHaveLength(1);
    expect(leaks(queued[0].body)).toEqual([]);
    shows(queued[0].body);
  });
});

describe("a database error in a cron route", () => {
  it("(c) the route's error log and its alert carry no params", async () => {
    process.env.CRON_SECRET = "s3cret";
    sweep.error = dbError();
    const { GET } = await import("@/app/api/cron/receipt-shortfalls/route");

    const res = await GET(new Request("https://x.test/api/cron/receipt-shortfalls", { headers: { authorization: "Bearer s3cret" } }));
    expect(res.status).toBe(502);

    const line = logged.find((l) => l.startsWith("[receipt-shortfalls]"))!;
    expect(line).toBeDefined();
    expect(leaks(line)).toEqual([]);
    shows(line);
    expect(queued).toHaveLength(1);
    expect(leaks(queued[0].body)).toEqual([]);
    shows(queued[0].body);
  });
});
