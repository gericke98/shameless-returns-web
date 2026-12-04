import { readFileSync } from "node:fs";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MIGRATIONS, settlementDatabase } from "./support/settlementDb";

// drizzle/0026 (K1): both cancellation paths on one command; refund
// obligations `conditional` on it, then owed or void. Pinned like the other
// migration tests: every invariant a constraint, re-runnable, in the chain
// right after 0025 — and it refuses to run over an unfinished pre-K1 command.

const MIGRATION = "drizzle/0026_cancel_commands_and_collection.sql";
const ORDER = "100";
const SUB = "11111111-1111-4111-8111-111111111111";
const REG = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CMD = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const CMD2 = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";

async function violated(statement: Promise<unknown>): Promise<string> {
  try {
    await statement;
  } catch (error: any) {
    return String(error?.constraint ?? error?.message);
  }
  return "(no violation)";
}

function seeded(env: ReturnType<typeof settlementDatabase>) {
  const q = async (s: string, p: any[] = []) => (await env.pg.query<any>(s, p)).rows;
  const seed = async () => {
    await q(`INSERT INTO parcel_registrations (id, order_id, origin) VALUES ($1, $2, 'lifecycle')`, [REG, ORDER]);
    const [{ id: pay }] = await q(
      `INSERT INTO order_payments (order_id, stripe_payment_intent, provenance) VALUES ($1, 'pi_1', 'portal_checkout') RETURNING id`,
      [ORDER]
    );
    return String(pay);
  };
  const command = (id: string, kind: string, state = "undispatched", payments: string | null = "{}") =>
    q(
      `INSERT INTO registration_commands (id, registration_id, order_id, kind, members, state, decided_by, payments, claim_token, dispatched_at, outcome_at)
       VALUES ($1, $2, $3, $4, ARRAY[$5::uuid], $6, 'test', $7::uuid[],
               CASE WHEN $6 = 'undispatched' THEN NULL ELSE gen_random_uuid() END,
               CASE WHEN $6 = 'undispatched' THEN NULL ELSE now() END,
               CASE WHEN $6 IN ('undispatched', 'dispatched') THEN NULL ELSE now() END)`,
      [id, REG, ORDER, kind, SUB, state, payments]
    );
  return { q, seed, command };
}

describe("drizzle/0026 — cancel commands own conditional refunds", () => {
  const env = settlementDatabase();
  const { q, seed, command } = seeded(env);
  beforeAll(() => env.ready);
  beforeEach(() => env.reset());

  it("a command is one of the two kinds; a live one carries its frozen payment set", async () => {
    await seed();
    expect(await violated(command(CMD, "teleport"))).toBe("registration_commands_kind_check");
    expect(await violated(command(CMD, "customer-cancel", "undispatched", null))).toBe("registration_commands_payments_check");
    await command(CMD, "customer-cancel");
  });

  it("one open cancellation per parcel, whichever path opened it; a terminal one does not count", async () => {
    await seed();
    await command(CMD, "customer-cancel");
    expect(await violated(command(CMD2, "amphora_cancel"))).toBe("registration_commands_one_open");
    await q(`UPDATE registration_commands SET state = 'refused', outcome_at = now() WHERE id = $1`, [CMD]);
    await command(CMD2, "amphora_cancel");
  });

  it("a conditional or void obligation names its command (of its order) and was never claimed for a send", async () => {
    const pay = await seed();
    await command(CMD, "customer-cancel", "undispatched", `{${pay}}`);
    const insert = (state: string, cmd: string | null, extra = "") =>
      q(`INSERT INTO payment_refunds (payment_id, order_id, reason, requested_by, state, command_id${extra ? ", claim_token, dispatched_at" : ""})
         VALUES ($1, $2, 'r', 't', $3, $4${extra})`, [pay, ORDER, state, cmd]);
    expect(await violated(insert("conditional", null))).toBe("payment_refunds_conditional_check");
    expect(await violated(insert("conditional", CMD, ", gen_random_uuid(), now()"))).toBe("payment_refunds_conditional_check");
    expect(await violated(insert("conditional", CMD2))).toBe("payment_refunds_command_fk");
    await insert("conditional", CMD);
    expect(
      await violated(q(`UPDATE payment_refunds SET state = 'owed', command_id = NULL, claim_token = gen_random_uuid(), dispatched_at = now(), outcome_at = now()`))
    ).toBe("payment_refunds_state_check");
    expect(await violated(q(`UPDATE payment_refunds SET state = 'void'`))).toBe("payment_refunds_outcome_check");
    await q(`UPDATE payment_refunds SET state = 'void', outcome_at = now()`);
    await q(`UPDATE payment_refunds SET state = 'undispatched', outcome_at = NULL`);
  });

  it("K3: the booking fact is all three columns or none, with who and an evidence object", async () => {
    await seed();
    const set = (cols: string) => q(`UPDATE parcel_registrations SET ${cols} WHERE id = $1`, [REG]);
    expect(await violated(set(`collection_confirmed_at = now()`))).toBe("parcel_registrations_collection_check");
    expect(await violated(set(`collection_confirmed_at = now(), collection_confirmed_by = ' ', collection_evidence = '{}'`))).toBe(
      "parcel_registrations_collection_check"
    );
    expect(await violated(set(`collection_confirmed_at = now(), collection_confirmed_by = 'ops', collection_evidence = '[]'`))).toBe(
      "parcel_registrations_collection_check"
    );
    await set(`collection_confirmed_at = now(), collection_confirmed_by = 'ops', collection_evidence = '{"source":"test"}'`);
    expect(await q(`SELECT collection_confirmed_by FROM parcel_registrations`)).toEqual([{ collection_confirmed_by: "ops" }]);
  });

  it("is in the chain right after 0025, and applying it again changes nothing", async () => {
    const at = MIGRATIONS.indexOf(MIGRATION);
    expect(MIGRATIONS[at - 1]).toBe("drizzle/0025_method_changes.sql");
    await seed();
    await command(CMD, "customer-cancel", "finished");
    await env.pg.exec(readFileSync(MIGRATION, "utf8"));
    expect(await q(`SELECT id, state FROM registration_commands`)).toEqual([{ id: CMD, state: "finished" }]);
  });
});

describe("drizzle/0026 — refuses to run over an unfinished pre-K1 command", () => {
  const env = settlementDatabase({ through: "0025" });
  const q = async (s: string, p: any[] = []) => (await env.pg.query<any>(s, p)).rows;
  beforeAll(() => env.ready);

  it("an unknown amphora_cancel (planned by the old code) stops it; once resolved, it applies", async () => {
    await q(`INSERT INTO parcel_registrations (id, order_id, origin) VALUES ($1, $2, 'lifecycle')`, [REG, ORDER]);
    await q(
      `INSERT INTO registration_commands (id, registration_id, order_id, kind, members, state, decided_by, claim_token, dispatched_at, outcome_at)
       VALUES ($1, $2, $3, 'amphora_cancel', ARRAY[$4::uuid], 'unknown', 'test', gen_random_uuid(), now(), now())`,
      [CMD, REG, ORDER, SUB]
    );
    await expect(env.pg.exec(readFileSync(MIGRATION, "utf8"))).rejects.toThrow(/unfinished registration command/);
    await q(`UPDATE registration_commands SET state = 'resolved' WHERE id = $1`, [CMD]);
    await env.pg.exec(readFileSync(MIGRATION, "utf8"));
    expect(await q(`SELECT payments FROM registration_commands`)).toEqual([{ payments: null }]);
  });
});
