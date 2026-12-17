import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { settlementDatabase } from "./support/settlementDb";
import { seedSubmission } from "./support/settlementSeed";
import { line } from "./support/planFixtures";

// F4 cutover B6: the operator's decision on ONE provider identity conflict
// (lib/server/identityConflicts.ts, drizzle/0033). Dry by default; by the
// conflict's stable id; audited (by, evidence); one guarded statement under
// the owner's locks; decided once. Real migrations on PGlite.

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
vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));

// R1-A4: the decision wakes the owner's waiting Amphora effects (recorded, not run).
const woken = vi.hoisted(() => [] as string[]);
vi.mock("@/lib/lifecycle/run", async (importOriginal) => ({
  ...(await importOriginal<any>()),
  startEffectDispatch: async (_job: unknown, effectId: string) => {
    woken.push(effectId);
  },
}));

import { systemTarget } from "@/lib/server/identity";
import { holdStartStatement } from "@/lib/stockHolds/start";
import { effectOwnerUncontested, holdUncontested, registrationUncontested } from "@/lib/server/amphoraIdentity";
import { resolveIdentityConflict, undecidedConflicts } from "@/lib/server/identityConflicts";
import { sys } from "./support/verified";

const q = async (s: string, p: any[] = []) => (await env.pg.query<any>(s, p)).rows;
const V = "gid://shopify/ProductVariant/11";
const job = sys;
const WHO = { by: "santi", evidence: "Amphora UI: order API-B is ours, API-C is a test" };

type Sub = { id: string; orderId: string; registrationId: string | null };
/** An accepted exchange of order `orderId`; its rows are numbered from the order id so two orders never share one. */
const accepted = (orderId = "100") => {
  const row = Number(orderId);
  return seedSubmission(env.pg, { orderId, lines: [line(row, { action: "CAMBIO", newVariantId: V, payCents: 0 }), line(row + 1)] }) as Promise<Sub>;
};
async function holdOf(s: Sub) {
  await env.transact([holdStartStatement(s.id, s.orderId, [{ productsorderId: Number(s.orderId), variantId: V, sku: "SKU-REPL" }], sql`true`)]);
  return (await q(`SELECT * FROM amphora_stock_holds WHERE submission_id = $1`, [s.id]))[0];
}
async function conflict(owner: { hold?: string; registration?: string }, kind: string, boundId: string | null, observed: string[]) {
  const [row] = await q(
    `INSERT INTO provider_identity_conflicts (stock_hold_id, registration_id, resource, correlation_key, kind, bound_id, observed_ids, source)
     VALUES ($1, $2, $3, 'our-key', $4, $5, $6, $7) RETURNING id`,
    [owner.hold ?? null, owner.registration ?? null, owner.hold ? "orders" : "returns", kind, boundId, observed, owner.hold ? "stock-hold-observe" : "amphora-create"]
  );
  return String(row.id);
}
const uncontested = async (holdId: string) =>
  (await env.readQuery(sql`SELECT ${holdUncontested(sql`h`)} AS ok FROM amphora_stock_holds h WHERE h.id = ${holdId}::uuid`)).rows[0].ok;
const decisionOf = async (id: string) =>
  (await q(`SELECT resolution, resolution_bound_id, resolved_by, resolution_evidence, resolved_at IS NOT NULL AS decided FROM provider_identity_conflicts WHERE id = $1`, [id]))[0];

beforeAll(() => env.ready);
beforeEach(async () => {
  await env.reset();
  woken.length = 0;
});

describe("resolve-identity-conflict", () => {
  it("a dry run reports the decision and writes nothing", async () => {
    const s = await accepted();
    const hold = await holdOf(s);
    await q(`UPDATE amphora_stock_holds SET amphora_order_id = 'API-A' WHERE id = $1`, [hold.id]);
    const id = await conflict({ hold: hold.id }, "mismatch", "API-A", ["API-B"]);
    const out = await resolveIdentityConflict(job, id, { verb: "binding-stands", ...WHO }, { write: false, mintOrder: (o: string) => systemTarget(o, "test") });
    expect(out).toMatchObject({ ok: true, written: false });
    expect((out as any).summary).toMatch(/mismatch on stock hold [^]* bound when seen: API-A; Amphora's ids under our key: API-B/);
    expect(await decisionOf(id)).toMatchObject({ decided: false, resolution: null });
    expect(await uncontested(hold.id)).toBe(false);
  });

  it("binding-stands: the decision is recorded with who and why, and the hold is no longer contested", async () => {
    const s = await accepted();
    const hold = await holdOf(s);
    await q(`UPDATE amphora_stock_holds SET amphora_order_id = 'API-A' WHERE id = $1`, [hold.id]);
    const id = await conflict({ hold: hold.id }, "mismatch", "API-A", ["API-B"]);
    expect(await resolveIdentityConflict(job, id, { verb: "binding-stands", ...WHO }, { write: true, mintOrder: (o: string) => systemTarget(o, "test") })).toMatchObject({ ok: true, written: true });
    expect(await decisionOf(id)).toEqual({ resolution: "binding-stands", resolution_bound_id: null, resolved_by: "santi", resolution_evidence: WHO.evidence, decided: true });
    expect(await uncontested(hold.id)).toBe(true);
    expect(await undecidedConflicts(10)).toEqual([]);
    expect((await q(`SELECT amphora_order_id FROM amphora_stock_holds WHERE id = $1`, [hold.id]))[0].amphora_order_id).toBe("API-A");
  });

  it("bind: an unbound hold with an ambiguous read binds one observed id in the same statement; the same evidence seen again is already decided", async () => {
    const s = await accepted();
    const hold = await holdOf(s);
    const id = await conflict({ hold: hold.id }, "ambiguous", null, ["API-B", "API-C"]);
    expect(await resolveIdentityConflict(job, id, { verb: "bind", providerId: "API-B", ...WHO }, { write: true, mintOrder: (o: string) => systemTarget(o, "test") })).toMatchObject({ ok: true, written: true });
    expect((await q(`SELECT amphora_order_id FROM amphora_stock_holds WHERE id = $1`, [hold.id]))[0].amphora_order_id).toBe("API-B");
    expect(await decisionOf(id)).toMatchObject({ resolution: "bound", resolution_bound_id: "API-B", decided: true });
    // The follow-up tuple: the hold now bound to API-B, Amphora still showing two orders.
    const follow = await q(
      `SELECT resolution, resolved_at IS NOT NULL AS decided FROM provider_identity_conflicts WHERE stock_hold_id = $1 AND bound_id = 'API-B'`,
      [hold.id]
    );
    expect(follow).toEqual([{ resolution: "binding-stands", decided: true }]);
    expect(await uncontested(hold.id)).toBe(true);
    // Observation re-recording that same tuple changes nothing (the unique evidence tuple).
    await q(
      `INSERT INTO provider_identity_conflicts (stock_hold_id, resource, correlation_key, kind, bound_id, observed_ids, source)
       VALUES ($1, 'orders', 'our-key', 'ambiguous', 'API-B', '{API-B,API-C}', 'stock-hold-observe')
       ON CONFLICT ((COALESCE(stock_hold_id, registration_id)), kind, (COALESCE(bound_id, '')), observed_ids) DO UPDATE SET last_seen_at = now()`,
      [hold.id]
    );
    expect(await uncontested(hold.id)).toBe(true);
  });

  it("refusals write nothing: bad id, blank audit, unknown, bind outside the observed ids, bind on a bound hold, bind on a parcel", async () => {
    const s = await accepted();
    const hold = await holdOf(s);
    const ambiguous = await conflict({ hold: hold.id }, "ambiguous", null, ["API-B", "API-C"]);
    const refuse = async (id: string, d: any) => {
      const out = await resolveIdentityConflict(job, id, d, { write: true, mintOrder: (o: string) => systemTarget(o, "test") });
      expect(out.ok).toBe(false);
      return (out as any).reason as string;
    };
    expect(await refuse("not-a-uuid", { verb: "binding-stands", ...WHO })).toMatch(/not a conflict id/);
    expect(await refuse(ambiguous, { verb: "binding-stands", by: " ", evidence: "e" })).toMatch(/--by is required/);
    expect(await refuse(ambiguous, { verb: "binding-stands", by: "santi", evidence: "" })).toMatch(/--evidence is required/);
    expect(await refuse("00000000-0000-4000-8000-00000000abcd", { verb: "binding-stands", ...WHO })).toMatch(/no conflict/);
    expect(await refuse(ambiguous, { verb: "bind", providerId: "API-Z", ...WHO })).toMatch(/not one of the conflict's observed ids/);

    const t = await accepted("200");
    const bound = await holdOf(t);
    await q(`UPDATE amphora_stock_holds SET amphora_order_id = 'API-A' WHERE id = $1`, [bound.id]);
    const mismatch = await conflict({ hold: bound.id }, "mismatch", "API-A", ["API-B"]);
    expect(await refuse(mismatch, { verb: "bind", providerId: "API-B", ...WHO })).toMatch(/is bound to API-A/);

    const parcel = await conflict({ registration: s.registrationId! }, "ambiguous", `RET ${s.registrationId}`, [`RET ${s.registrationId}`, "RET 9"]);
    expect(await refuse(parcel, { verb: "bind", providerId: "RET 9", ...WHO })).toMatch(/--bind is for a stock hold/);

    expect(await undecidedConflicts(10)).toHaveLength(3);
  });

  it("a binding that moved since the evidence was seen is refused (read it again)", async () => {
    const s = await accepted();
    const hold = await holdOf(s);
    const id = await conflict({ hold: hold.id }, "ambiguous", null, ["API-B", "API-C"]);
    await q(`UPDATE amphora_stock_holds SET amphora_order_id = 'API-C' WHERE id = $1`, [hold.id]);
    const out = await resolveIdentityConflict(job, id, { verb: "binding-stands", ...WHO }, { write: true, mintOrder: (o: string) => systemTarget(o, "test") });
    expect(out).toMatchObject({ ok: false });
    expect((out as any).reason).toMatch(/binding moved since the conflict was seen \(unbound → API-C\)/);
    expect(await decisionOf(id)).toMatchObject({ decided: false });
  });

  it("bind: an id another hold owns is refused by the guarded statement — nothing written (RG001)", async () => {
    const s = await accepted();
    const hold = await holdOf(s);
    const other = await holdOf(await accepted("200"));
    await q(`UPDATE amphora_stock_holds SET amphora_order_id = 'API-B' WHERE id = $1`, [other.id]);
    const id = await conflict({ hold: hold.id }, "ambiguous", null, ["API-B", "API-C"]);
    const out = await resolveIdentityConflict(job, id, { verb: "bind", providerId: "API-B", ...WHO }, { write: true, mintOrder: (o: string) => systemTarget(o, "test") });
    expect(out).toMatchObject({ ok: false });
    expect((out as any).reason).toMatch(/nothing written: hold-not-bindable/);
    expect(await decisionOf(id)).toMatchObject({ decided: false });
    expect((await q(`SELECT amphora_order_id FROM amphora_stock_holds WHERE id = $1`, [hold.id]))[0].amphora_order_id).toBeNull();
  });

  it("a parcel's conflict: binding-stands under the registration's locks unblocks registrationUncontested", async () => {
    const s = await accepted();
    const ret = `RET ${s.registrationId}`;
    const id = await conflict({ registration: s.registrationId! }, "ambiguous", ret, [ret, "RET 9"]);
    const contested = async () =>
      (await env.readQuery(sql`SELECT ${registrationUncontested(sql`r`)} AS ok FROM parcel_registrations r WHERE r.id = ${s.registrationId}::uuid`)).rows[0].ok;
    expect(await contested()).toBe(false);
    expect(await resolveIdentityConflict(job, id, { verb: "binding-stands", ...WHO }, { write: true, mintOrder: (o: string) => systemTarget(o, "test") })).toMatchObject({ ok: true, written: true });
    expect(await contested()).toBe(true);
  });

  it("decided once: a second decision is refused, and the database refuses to change a decision or its evidence", async () => {
    const s = await accepted();
    const hold = await holdOf(s);
    const id = await conflict({ hold: hold.id }, "ambiguous", null, ["API-B", "API-C"]);
    await resolveIdentityConflict(job, id, { verb: "binding-stands", ...WHO }, { write: true, mintOrder: (o: string) => systemTarget(o, "test") });
    const again = await resolveIdentityConflict(job, id, { verb: "binding-stands", ...WHO }, { write: true, mintOrder: (o: string) => systemTarget(o, "test") });
    expect(again).toMatchObject({ ok: false });
    expect((again as any).reason).toMatch(/already decided \(binding-stands by santi/);
    await expect(q(`UPDATE provider_identity_conflicts SET resolved_by = 'someone' WHERE id = $1`, [id])).rejects.toThrow(/is decided once/);
    await expect(q(`UPDATE provider_identity_conflicts SET observed_ids = '{API-B,API-D}' WHERE id = $1`, [id])).rejects.toThrow(/evidence of .* is immutable/);
    await expect(
      q(`UPDATE provider_identity_conflicts SET resolution = 'bound', resolution_bound_id = 'API-Z' WHERE id = $1`, [id])
    ).rejects.toThrow(/resolution_check|decided once/);
  });
});

describe("R1-A4: what an undecided conflict blocks at the claim, and what its decision wakes", () => {
  const blocked = async (effectId: string) =>
    !(await env.readQuery(sql`SELECT ${effectOwnerUncontested(sql`e`)} AS ok FROM shipment_effects e WHERE e.id = ${effectId}::uuid`)).rows[0].ok;

  it("a parcel's conflict blocks its Amphora effects (create, approve, pickup) and no email; decided → the waiting ones are woken", async () => {
    const s = await accepted();
    const [sh] = await q(`SELECT id FROM return_shipments WHERE submission_id = $1`, [s.id]);
    const insert = async (kind: string, key: string) =>
      String((await q(`INSERT INTO shipment_effects (shipment_id, kind, command_key) VALUES ($1, $2, $3) RETURNING id`, [sh.id, kind, key]))[0].id);
    const approve = await insert("amphora_approve", "approve-1");
    const create = await insert("amphora_create", "create-1");
    const email = await insert("notify", "confirmation");
    const [{ amphora_return_id: bound }] = await q(`SELECT amphora_return_id FROM parcel_registrations WHERE id = $1`, [s.registrationId]);
    const c = await conflict({ registration: s.registrationId! }, "ambiguous", bound, ["RET 1", "RET 2"]);
    expect(await blocked(approve)).toBe(true);
    expect(await blocked(create)).toBe(true);
    expect(await blocked(email)).toBe(false);
    expect(await resolveIdentityConflict(job, c, { verb: "binding-stands", ...WHO }, { write: true, mintOrder: (o: string) => systemTarget(o, "test") })).toMatchObject({ ok: true, written: true });
    expect(await blocked(approve)).toBe(false);
    expect(woken.sort()).toEqual([approve, create].sort());
  });

  it("a hold's conflict blocks only that hold's effects; a second undecided conflict on the same owner keeps them waiting", async () => {
    const s = await accepted();
    const hold = await holdOf(s);
    const [reserve] = await q(`SELECT id FROM shipment_effects WHERE stock_hold_id = $1 AND kind = 'amphora_reserve'`, [hold.id]);
    const first = await conflict({ hold: hold.id }, "ambiguous", null, ["API 1", "API 2"]);
    await conflict({ hold: hold.id }, "ambiguous", null, ["API 1", "API 3"]);
    expect(await blocked(String(reserve.id))).toBe(true);
    expect(await resolveIdentityConflict(job, first, { verb: "binding-stands", ...WHO }, { write: true, mintOrder: (o: string) => systemTarget(o, "test") })).toMatchObject({ ok: true });
    expect(await blocked(String(reserve.id))).toBe(true);
    expect(woken).toEqual([]);
  });
});
