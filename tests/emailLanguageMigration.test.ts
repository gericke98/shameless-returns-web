import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { settlementDatabase } from "./support/settlementDb";

// drizzle/0030 (plan 2026-12-16 Rev 3, D11-A + D12-A), on the REAL chain
// through 0029: the census gives every existing submission and parcel its
// order's stored language, explicitly (`order-record`, or Spanish recorded as
// `no-record`); afterwards the language is NOT NULL, CHECKed and immutable, and
// a submit command's id always carries its canonical request.

const MIGRATION = readFileSync("drizzle/0030_email_language_and_command_payload.sql", "utf8");
// A fresh chain per test: 0030 changes the tables (columns, NOT NULL, triggers).
let pg: PGlite;
const q = async (text: string, params: any[] = []) => (await pg.query<any>(text, params)).rows;
const failure = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (error: any) {
    return String(error?.message ?? error);
  }
  return "no error";
};

const submission = (id: string, order: string, extra = "", extraValues = "") =>
  q(`INSERT INTO return_submissions (id, order_id, state, tender, return_method, return_leg_cents, outbound_leg_cents,
       charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents, stripe_charge_cents, waived_cents,
       owed_cents, residual_cents, accepted_at${extra})
     VALUES ($1, $2, 'accepted', 'refund', 'CORREOS', 0,0,0,0,0,0,0,0,0,0, now()${extraValues})`, [id, order]);
const S = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;

beforeEach(async () => {
  const fresh = settlementDatabase({ through: "0029" });
  await fresh.ready;
  pg = fresh.pg;
});

async function historicalWorld() {
  await q(`INSERT INTO orders (id, order_number, locale) VALUES ('en1', '#1', 'en'), ('es1', '#2', 'es'), ('none', '#3', NULL), ('junk', '#4', 'de')`);
  await submission(S(1), "en1");
  await submission(S(2), "es1");
  await submission(S(3), "none");
  await submission(S(4), "junk");
  await submission(S(5), "gone"); // its order row is not there at all
  // A historical parcel with NO submission (a legacy decision's unowned manifest).
  await q(`INSERT INTO parcel_decisions (id, order_id, payload, decided_by, evidence) VALUES ($1, 'en1', '{}'::jsonb, 'ops', '{}'::jsonb)`, [S(9)]);
  await q(`INSERT INTO parcel_registrations (id, order_id, origin, decision_id) VALUES ($1, 'en1', 'legacy', $1)`, [S(9)]);
  await q(`INSERT INTO parcel_decisions (id, order_id, payload, decided_by, evidence) VALUES ($1, 'none', '{}'::jsonb, 'ops', '{}'::jsonb)`, [S(8)]);
  await q(`INSERT INTO parcel_registrations (id, order_id, origin, decision_id) VALUES ($1, 'none', 'legacy', $1)`, [S(8)]);
}

describe("drizzle/0030 — the census", () => {
  it("every existing submission takes its order's stored language; none stored → es, basis no-record", async () => {
    await historicalWorld();
    await pg.exec(MIGRATION);
    expect(await q(`SELECT order_id, email_locale, email_locale_basis FROM return_submissions ORDER BY id`)).toEqual([
      { order_id: "en1", email_locale: "en", email_locale_basis: "order-record" },
      { order_id: "es1", email_locale: "es", email_locale_basis: "order-record" },
      { order_id: "none", email_locale: "es", email_locale_basis: "no-record" },
      { order_id: "junk", email_locale: "es", email_locale_basis: "no-record" },
      { order_id: "gone", email_locale: "es", email_locale_basis: "no-record" },
    ]);
  });

  it("a historical parcel without a submission takes its order's language the same way", async () => {
    await historicalWorld();
    await pg.exec(MIGRATION);
    expect(await q(`SELECT order_id, email_locale, email_locale_basis FROM parcel_registrations ORDER BY order_id`)).toEqual([
      { order_id: "en1", email_locale: "en", email_locale_basis: "order-record" },
      { order_id: "none", email_locale: "es", email_locale_basis: "no-record" },
    ]);
  });

  it("is safe to apply twice (applied by hand): nothing it decided changes", async () => {
    await historicalWorld();
    await pg.exec(MIGRATION);
    const before = await q(`SELECT id, email_locale, email_locale_basis FROM return_submissions ORDER BY id`);
    await pg.exec(MIGRATION);
    expect(await q(`SELECT id, email_locale, email_locale_basis FROM return_submissions ORDER BY id`)).toEqual(before);
  });

  it("a database that already holds a command without its payload fails loudly", async () => {
    await q(`INSERT INTO orders (id, order_number, locale) VALUES ('o', '#9', 'es')`);
    await submission(S(1), "o", ", command_id", ", gen_random_uuid()");
    expect(await failure(pg.exec(MIGRATION))).toMatch(/command_payload_check/);
  });
});

describe("drizzle/0030 — afterwards", () => {
  beforeEach(async () => {
    await q(`INSERT INTO orders (id, order_number, locale) VALUES ('o', '#9', 'es')`);
    await pg.exec(MIGRATION);
  });

  it("a submission or parcel without a language is refused (NOT NULL): there is no default", async () => {
    expect(await failure(submission(S(1), "o"))).toMatch(/email_locale/);
    expect(await failure(q(`INSERT INTO parcel_registrations (order_id, origin) VALUES ('o', 'lifecycle')`))).toMatch(/email_locale/);
  });

  it("only es/en, and only the named bases", async () => {
    expect(await failure(submission(S(1), "o", ", email_locale, email_locale_basis", ", 'de', 'request'"))).toMatch(/email_locale_check/);
    expect(await failure(submission(S(1), "o", ", email_locale, email_locale_basis", ", 'es', 'submission'"))).toMatch(/email_locale_basis_check/);
    expect(await failure(q(`INSERT INTO parcel_registrations (order_id, origin, email_locale, email_locale_basis) VALUES ('o', 'lifecycle', 'es', 'request')`)))
      .toMatch(/email_locale_basis_check/);
  });

  it("the language is decided once: an UPDATE of it is refused, other columns stay writable", async () => {
    await submission(S(1), "o", ", email_locale, email_locale_basis", ", 'en', 'request'");
    expect(await failure(q(`UPDATE return_submissions SET email_locale = 'es' WHERE id = $1`, [S(1)]))).toMatch(/decided once/);
    await q(`UPDATE return_submissions SET failed_reason = 'x' WHERE id = $1`, [S(1)]);
    expect((await q(`SELECT email_locale FROM return_submissions`))[0].email_locale).toBe("en");
  });

  it("a command id always carries its canonical request, which is stored once", async () => {
    expect(await failure(submission(S(1), "o", ", email_locale, email_locale_basis, command_id", ", 'es', 'request', gen_random_uuid()")))
      .toMatch(/command_payload_check/);
    await submission(S(2), "o", ", email_locale, email_locale_basis, command_id, command_payload",
      `, 'es', 'request', gen_random_uuid(), '{"v":1,"method":"CORREOS","payout":"refund"}'::jsonb`);
    expect(await failure(q(`UPDATE return_submissions SET command_payload = '{"v":1,"method":"SELF","payout":"refund"}'::jsonb WHERE id = $1`, [S(2)])))
      .toMatch(/stored once/);
  });
});
