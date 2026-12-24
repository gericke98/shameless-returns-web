import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { lockWaiters, pg16Available, startPg16 } from "./support/pg16";
import { sys } from "./support/verified";

// F-R4-1 (plan 2026-12-24 M1): carrier observations — stored append-only with
// stable ids, each naming its captured subject under its order and the
// subject's own number; a Correos read is stored as read (outcome unknown); a
// person's observation interprets a MATCHED read or is independent with a ref.

vi.mock("server-only", () => ({}));
vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));
const pglite: any = settlementDatabase();
let active: any = pglite;
vi.mock("@/db/drizzle", async () =>
  (await import("./support/drizzleMock")).drizzleModule({
    get default() {
      return active.db;
    },
    transact: (s: any[]) => active.transact(s),
    readQuery: (s: any) => active.readQuery(s),
  } as any)
);

const mod = () => import("@/lib/parcels/carrierObservations");
const q = async (text: string, params: any[] = []) => (await (active.pg ?? active.pool).query(text, params)).rows;

/** Correos's answer for a number it knows (codEnvio matches, one event). */
const matched = (number: string, events = [{ codEvento: "A090000V", desTextoResumen: "Prerregistrado" }]) => [
  { codEnvio: number, error: { codError: "0", desError: "" }, eventos: events },
];
const noTrace = [{ error: { codError: "3", desError: "Sin Trazabilidad" } }];

async function seed() {
  await q(`INSERT INTO orders (id, order_number) VALUES ('100', '#100')`);
  await q(`INSERT INTO return_labels (id, order_id, tracking_number, pdf_base64) VALUES (7, '100', 'PQ-7', 'x')`);
  await q(`INSERT INTO cutover_evidence (order_id, subject_kind, subject_id, payload) VALUES ('100', 'label', '7', '{"trackingNumber":"PQ-7"}')`);
  await q(`INSERT INTO cutover_evidence (order_id, subject_kind, subject_id, payload) VALUES ('100', 'amphora_record', 'RET 9', $1::jsonb)`, [
    JSON.stringify({ id: "RET 9", carrier: "DHP", carrier_number: "JJD1" }),
  ]);
  await q(`INSERT INTO cutover_evidence (order_id, subject_kind, subject_id, payload) VALUES ('100', 'amphora_record', 'RET 10', $1::jsonb)`, [
    JSON.stringify({ id: "RET 10", carrier: "correos", carrier_number: "PQ10" }),
  ]);
}

const obs = (over: Record<string, unknown> = {}) => ({
  id: randomUUID(),
  order_id: "100",
  subject_kind: "amphora_record",
  subject_id: "RET 9",
  locator: "jjd1",
  carrier: "DHP",
  outcome: "delivered",
  events: ["Delivered to Amphora 2026-11-02"],
  observed_by: "santi",
  observed_at: "2026-12-24T09:00:00Z",
  basis: "independent",
  ref: "dhl.com tracking page, screenshot cutover/RET9.png",
  ...over,
});

describe("parseObservations", () => {
  it("types every field and refuses the whole file on any problem", async () => {
    const { parseObservations } = await mod();
    expect(parseObservations(JSON.stringify([obs()]))).toMatchObject({ ok: true });
    const problems = (x: unknown) => {
      const r = parseObservations(JSON.stringify(x));
      return r.ok ? [] : r.problems.join(" | ");
    };
    expect(problems([obs({ extra: 1 })])).toMatch(/unknown field extra/);
    expect(problems([obs({ id: "1" })])).toMatch(/id must be a uuid/);
    expect(problems([obs({ outcome: "moved" })])).toMatch(/outcome must be one of/);
    expect(problems([obs({ events: [] })])).toMatch(/events must name/);
    expect(problems([obs({ ref: undefined })])).toMatch(/independent observation says where/);
    expect(problems([obs({ basis: "interprets-read", ref: undefined })])).toMatch(/names the Correos read it interprets/);
    expect(problems([obs({ based_on: randomUUID() })])).toMatch(/interprets no read/);
    const one = obs();
    expect(problems([one, one])).toMatch(/appears twice/);
    expect(problems({})).toMatch(/non-empty JSON array/);
  });
});

describe("carrier observations on PGlite", () => {
  beforeAll(async () => {
    await active.ready;
  });
  beforeEach(async () => {
    await active.reset();
    await seed();
  });

  it("reads Correos only for a label and a CORREOS record, stores each read as read (outcome unknown), and stores nothing on a dry run", async () => {
    const { runCarrierEvidence } = await mod();
    const asked: string[] = [];
    const readCorreos = async (n: string) => (asked.push(n), n === "PQ7" ? { ok: true as const, payload: matched("PQ7") } : { ok: true as const, payload: noTrace });
    const dry = await runCarrierEvidence(sys, { readCorreos }, { write: false });
    expect(asked.sort()).toEqual(["PQ10", "PQ7"]);
    expect(dry.reads.map((r) => [r.subject, r.readStatus])).toEqual([
      ["100 amphora_record RET 10", "no-trace-or-other-number"],
      ["100 label 7", "matched"],
    ]);
    expect(await q(`SELECT 1 FROM carrier_observations`)).toEqual([]);
    const run = await runCarrierEvidence(sys, { readCorreos }, { write: true });
    expect(run.ok).toBe(true);
    const rows = await q(`SELECT subject_id, locator, carrier, source, outcome, read_status, interpretable FROM carrier_observations ORDER BY subject_id`);
    expect(rows).toEqual([
      { subject_id: "7", locator: "PQ7", carrier: "CORREOS", source: "correos", outcome: "unknown", read_status: "matched", interpretable: true },
      { subject_id: "RET 10", locator: "PQ10", carrier: "CORREOS", source: "correos", outcome: "unknown", read_status: "no-trace-or-other-number", interpretable: false },
    ]);
    expect(run.withoutOutcome).toEqual(["100 amphora_record RET 10", "100 amphora_record RET 9", "100 label 7"]);
  });

  it("a transport failure stores nothing for that subject and fails the phase", async () => {
    const { runCarrierEvidence } = await mod();
    const run = await runCarrierEvidence(sys, { readCorreos: async () => ({ ok: false as const, error: "ETIMEDOUT" }) }, { write: true });
    expect(run.ok).toBe(false);
    expect(run.reads.every((r) => r.error === "ETIMEDOUT" && r.id === null)).toBe(true);
    expect(await q(`SELECT 1 FROM carrier_observations`)).toEqual([]);
  });

  it("an independent observation is stored once; same id and content replays; same id, other content is refused", async () => {
    const { runCarrierEvidence } = await mod();
    const none = { readCorreos: async () => ({ ok: false as const, error: "unused" }) };
    const o = obs() as any;
    const first = await runCarrierEvidence(sys, none, { write: true, order: "100", observations: [o] });
    expect(first.observations).toEqual([{ id: o.id, result: "stored", refused: null }]);
    expect((await q(`SELECT locator, basis, ref FROM carrier_observations WHERE id = $1`, [o.id]))[0]).toEqual({ locator: "JJD1", basis: "independent", ref: o.ref });
    const again = await runCarrierEvidence(sys, none, { write: true, observations: [o] });
    expect(again.observations[0].result).toBe("already stored");
    const changed = await runCarrierEvidence(sys, none, { write: true, observations: [{ ...o, outcome: "not-shipped" }] });
    expect(changed.observations[0]).toEqual({ id: o.id, result: "refused", refused: `observation-id-reused:${o.id}` });
    expect(changed.ok).toBe(false);
    expect(again.withoutOutcome).not.toContain("100 amphora_record RET 9");
  });

  it("refuses an observation for another number, an uncaptured subject, an independent one over a matched read, and a based_on that is not a matched read", async () => {
    const { runCarrierEvidence } = await mod();
    const readCorreos = async (n: string) => ({ ok: true as const, payload: n === "PQ7" ? matched("PQ7") : noTrace });
    const reads = await runCarrierEvidence(sys, { readCorreos }, { write: true });
    const labelRead = reads.reads.find((r) => r.subject === "100 label 7")!.id!;
    const recordRead = reads.reads.find((r) => r.subject === "100 amphora_record RET 10")!.id!;
    // Every later run reads again (a failed read would refuse the subject's observations).
    const none = { readCorreos };
    const refusedOf = async (o: any) => (await runCarrierEvidence(sys, none, { write: true, order: "100", observations: [o] })).observations[0].refused;
    expect(await refusedOf(obs({ locator: "JJD2" }))).toBe("observation-not-for-subject-number:amphora_record:RET 9");
    expect(await refusedOf(obs({ subject_id: "RET 99" }))).toBe("subject-not-captured:amphora_record:RET 99");
    const onLabel = { subject_kind: "label", subject_id: "7", locator: "PQ7", carrier: "CORREOS" };
    expect(await refusedOf(obs(onLabel))).toBe("matched-read-exists:label:7");
    const interprets = (based_on: string, over = {}) => obs({ ...onLabel, basis: "interprets-read", ref: undefined, based_on, ...over });
    expect(await refusedOf(interprets(recordRead))).toBe(`based-on-not-a-matched-read:${recordRead}`);
    // A no-trace read cannot be interpreted: the record gets an independent observation instead.
    expect(await refusedOf(obs({ subject_id: "RET 10", locator: "PQ10", carrier: "CORREOS", basis: "interprets-read", ref: undefined, based_on: recordRead }))).toBe(
      `based-on-not-a-matched-read:${recordRead}`
    );
    expect(await refusedOf(interprets(labelRead, { outcome: "not-shipped" }))).toBeNull();
  });

  it("Codex code review 3: the operator's carrier must be the subject's own (a label is Correos's, a record's is Amphora's carrier code)", async () => {
    const { runCarrierEvidence } = await mod();
    const readCorreos = async (n: string) => ({ ok: true as const, payload: n === "PQ7" ? matched("PQ7") : noTrace });
    const reads = await runCarrierEvidence(sys, { readCorreos }, { write: true });
    const labelRead = reads.reads.find((r) => r.subject === "100 label 7")!.id!;
    const none = { readCorreos: async () => ({ ok: true as const, payload: noTrace }) };
    const refusedOf = async (o: any) => (await runCarrierEvidence(sys, none, { write: true, order: "100", observations: [o] })).observations[0].refused;
    expect(await refusedOf(obs({ carrier: "UPS" }))).toBe("observation-not-for-subject-carrier:amphora_record:RET 9");
    expect(
      await refusedOf(obs({ subject_kind: "label", subject_id: "7", locator: "PQ7", carrier: "UPS", basis: "interprets-read", ref: undefined, based_on: labelRead }))
    ).toBe("observation-not-for-subject-carrier:label:7");
    // The code is compared canonically and stored canonically.
    const ok = obs({ carrier: "dhp" }) as any;
    expect(await refusedOf(ok)).toBeNull();
    expect((await q(`SELECT carrier FROM carrier_observations WHERE id = $1`, [ok.id]))[0]).toEqual({ carrier: "DHP" });
  });

  it("Codex code review 4: the file is checked against this run's own reads, its scope and its failures, on the dry run as on the write", async () => {
    const { runCarrierEvidence } = await mod();
    const onLabel = obs({ subject_kind: "label", subject_id: "7", locator: "PQ7", carrier: "CORREOS" }) as any;
    // No read stored yet: this run's matched read already rules out an independent observation, dry and write alike.
    const matchedNow = { readCorreos: async (n: string) => ({ ok: true as const, payload: n === "PQ7" ? matched("PQ7") : noTrace }) };
    const dry = await runCarrierEvidence(sys, matchedNow, { write: false, observations: [onLabel] });
    expect(dry.observations[0].refused).toBe("matched-read-exists:label:7");
    // A failed read of the subject leaves nothing to observe it against.
    const failing = { readCorreos: async () => ({ ok: false as const, error: "ETIMEDOUT" }) };
    expect((await runCarrierEvidence(sys, failing, { write: false, observations: [onLabel] })).observations[0].refused).toBe("carrier-read-failed:label:7");
    // An entry for an order outside --order is refused, not processed.
    const other = obs({ order_id: "200" }) as any;
    expect((await runCarrierEvidence(sys, matchedNow, { write: false, order: "100", observations: [other] })).observations[0].refused).toBe("observation-outside-order:200");
    expect(await q(`SELECT 1 FROM carrier_observations WHERE source = 'operator'`)).toEqual([]);
  });

  it("Codex code review 4: one refused entry stores none of the file", async () => {
    const { runCarrierEvidence } = await mod();
    const none = { readCorreos: async () => ({ ok: true as const, payload: noTrace }) };
    const good = obs() as any;
    const bad = obs({ subject_id: "RET 99" }) as any;
    const run = await runCarrierEvidence(sys, none, { write: true, order: "100", observations: [good, bad] });
    expect(run.ok).toBe(false);
    expect(run.observations).toEqual([
      { id: good.id, result: "not stored (the file was refused)", refused: null },
      { id: bad.id, result: "refused", refused: "subject-not-captured:amphora_record:RET 99" },
    ]);
    expect(await q(`SELECT 1 FROM carrier_observations WHERE source = 'operator'`)).toEqual([]);
  });

  it("the table enforces it too: write-once, a based_on that is a matched read of the same subject and number, a Correos read never carries an outcome", async () => {
    const { runCarrierEvidence } = await mod();
    const reads = await runCarrierEvidence(sys, { readCorreos: async (n: string) => ({ ok: true as const, payload: n === "PQ7" ? matched("PQ7") : noTrace }) }, { write: true });
    const recordRead = reads.reads.find((r) => r.subject === "100 amphora_record RET 10")!.id!;
    await expect(q(`UPDATE carrier_observations SET outcome = 'delivered'`)).rejects.toThrow();
    await expect(q(`DELETE FROM carrier_observations`)).rejects.toThrow();
    await expect(
      q(`INSERT INTO carrier_observations (id, order_id, subject_kind, subject_id, locator, carrier, source, basis, based_on, outcome, events, observed_by, payload, read_at)
         VALUES ($1, '100', 'amphora_record', 'RET 10', 'PQ10', 'CORREOS', 'operator', 'interprets-read', $2, 'delivered', '["x"]', 'p', '{}', now())`, [randomUUID(), recordRead])
    ).rejects.toThrow(/carrier_observations_based_on_fk/);
    await expect(
      q(`INSERT INTO carrier_observations (id, order_id, subject_kind, subject_id, locator, carrier, source, read_status, outcome, events, observed_by, payload, read_at)
         VALUES ($1, '100', 'label', '7', 'PQ7', 'CORREOS', 'correos', 'matched', 'delivered', '[]', 'c', '{}', now())`, [randomUUID()])
    ).rejects.toThrow(/carrier_observations_shape_check/);
    await expect(
      q(`INSERT INTO carrier_observations (id, order_id, subject_kind, subject_id, locator, carrier, source, basis, ref, outcome, events, observed_by, payload, read_at)
         VALUES ($1, '200', 'label', '7', 'PQ7', 'CORREOS', 'operator', 'independent', 'r', 'delivered', '["x"]', 'p', '{}', now())`, [randomUUID()])
    ).rejects.toThrow(/carrier_observations_subject_fk/);
  });
});

// ── the id race, on two real connections ─────────────────────────────────────
describe.skipIf(!pg16Available)("Codex code review 5 on PostgreSQL 16: an observation id claimed concurrently by another order", () => {
  let pg16: Awaited<ReturnType<typeof startPg16>>;
  beforeAll(async () => {
    pg16 = await startPg16();
    active = pg16;
  }, 60_000);
  afterAll(async () => {
    active = pglite;
    await pg16?.stop();
  });
  beforeEach(async () => {
    await pg16.reset();
    await seed();
    await q(`INSERT INTO orders (id, order_number) VALUES ('200', '#200')`);
    await q(`INSERT INTO cutover_evidence (order_id, subject_kind, subject_id, payload) VALUES ('200', 'amphora_record', 'RET 20', $1::jsonb)`, [
      JSON.stringify({ id: "RET 20", carrier: "UPS", carrier_number: "1Z20" }),
    ]);
  });

  it("the writer that loses the id refuses its whole file instead of reporting the winner's row as its own", async () => {
    const { runCarrierEvidence } = await mod();
    const mine = obs() as any;
    const holder = await pg16.pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query(
        `INSERT INTO carrier_observations (id, order_id, subject_kind, subject_id, locator, carrier, source, basis, ref, outcome, events, observed_by, payload, read_at)
         VALUES ($1, '200', 'amphora_record', 'RET 20', '1Z20', 'UPS', 'operator', 'independent', 'r', 'delivered', '["x"]', 'p', '{}', now())`,
        [mine.id]
      );
      const run = runCarrierEvidence(sys, { readCorreos: async () => ({ ok: true as const, payload: noTrace }) }, { write: true, order: "100", observations: [mine] });
      await lockWaiters(pg16.pool as any, 1);
      await holder.query("COMMIT");
      const report = await run;
      expect(report.ok).toBe(false);
      expect(report.observations).toEqual([{ id: mine.id, result: "refused", refused: `observation-id-reused:${mine.id}` }]);
      expect(await q(`SELECT order_id FROM carrier_observations WHERE id = $1`, [mine.id])).toEqual([{ order_id: "200" }]);
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      holder.release();
    }
  });
});
