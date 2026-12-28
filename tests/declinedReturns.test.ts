import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi, beforeEach } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { sys } from "./support/verified";

// S3 = A / F-R4-5 / Q10 (plan 2026-12-24 Addendum A4): the returns Santi
// declined on 19 Dec are explicit input data (a reviewed TSV, pinned by its
// sha256); each is read live from Shopify BY ITS RETURN GID and must be
// DECLINED on its listed order, and is reconciled with the local census and
// capture. Read-only; any refusal fails the step.

vi.mock("server-only", () => ({}));
vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));
let env: any = settlementDatabase();
vi.mock("@/db/drizzle", async () =>
  (await import("./support/drizzleMock")).drizzleModule({
    get default() {
      return env.db;
    },
    transact: (s: any[]) => env.transact(s),
    readQuery: (s: any) => env.readQuery(s),
  } as any)
);

const mod = () => import("@/lib/parcels/declinedReturns");
const q = async (text: string, params: any[] = []) => (await env.pg.query(text, params)).rows;
const sha = (text: string) => createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");

const R = (n: number) => `gid://shopify/Return/${n}`;
const O = (n: number) => `gid://shopify/Order/${n}`;
const HEADER = "event_time\torder_gid\torder_name\treturn_gid\treturn_name\tstatus\treturn_created\tdecline_reason\tdecline_note\tqty";
const line = (order: number, ret: number, status = "DECLINED") =>
  `2026-12-19T16:33:24Z\t${O(order)}\t#${order}\t${R(ret)}\t#${order}-R1\t${status}\t2026-06-21T07:45:10Z\tOTHER\tNone\t1`;
const tsv = (...lines: string[]) => [HEADER, ...lines].join("\n") + "\n";

/** Live Shopify, by Return GID (the fake of readReturnFacts). */
let live: Record<string, { status: string; orderGid: string } | "unreadable"> = {};
const providers = {
  returnById: async (gid: string) => {
    const r = live[gid];
    if (r === "unreadable") return { ok: false as const, error: "HTTP 502" };
    return { ok: true as const, value: r ? { returnGid: gid, status: r.status, orderGid: r.orderGid } : null };
  },
};

beforeEach(async () => {
  env = settlementDatabase();
  await env.ready;
  live = {};
});

describe("parseDeclinedList", () => {
  it("reads the stored list of 19 Dec: 17 distinct returns, each with its order", async () => {
    const { parseDeclinedList } = await mod();
    const text = readFileSync(join(__dirname, "../docs/superpowers/plans/2026-12-19-declined17.tsv"), "utf8");
    const parsed = parseDeclinedList(text);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.entries).toHaveLength(17);
    expect(new Set(parsed.entries.map((e) => e.returnGid)).size).toBe(17);
    expect(parsed.entries[0]).toEqual({ returnGid: R(53693120838), orderGid: O(13021310288198) });
  });

  it("refuses the whole file on any problem: columns, GID kinds, a status other than DECLINED, a duplicate, nothing listed", async () => {
    const { parseDeclinedList } = await mod();
    const problems = (text: string) => {
      const r = parseDeclinedList(text);
      return r.ok ? "" : r.problems.join(" | ");
    };
    expect(problems(tsv(line(1, 11)))).toBe("");
    expect(problems("return_gid\tstatus\n" + `${R(1)}\tDECLINED\n`)).toMatch(/header must name order_gid/);
    expect(problems(tsv(line(1, 11).replace(R(11), O(11))))).toMatch(/line 2: return_gid/);
    expect(problems(tsv(line(1, 11).replace(O(1), R(1))))).toMatch(/line 2: order_gid/);
    expect(problems(tsv(line(1, 11, "CLOSED")))).toMatch(/line 2: status CLOSED, not DECLINED/);
    expect(problems(tsv(line(1, 11), line(2, 11)))).toMatch(/line 3: return .*11 listed twice/);
    expect(problems(tsv(line(1, 11) + "\textra"))).toMatch(/line 2: expected 10 cells/);
    expect(problems(HEADER + "\n")).toMatch(/lists no return/);
  });
});

describe("verifyDeclined", () => {
  it("every listed return DECLINED live on its order, none in the census: all outside-census, ok", async () => {
    const { parseDeclinedList, verifyDeclined } = await mod();
    const parsed = parseDeclinedList(tsv(line(1, 11), line(2, 22)));
    if (!parsed.ok) throw new Error("fixture");
    live = { [R(11)]: { status: "DECLINED", orderGid: O(1) }, [R(22)]: { status: "DECLINED", orderGid: O(2) } };
    // Order 2 exists locally with no return state: outside the census too.
    await q(`INSERT INTO orders (id, order_number) VALUES ('2', '#2')`);
    const report = await verifyDeclined(providers, parsed.entries);
    expect(report.ok).toBe(true);
    expect(report.outcomes.map((o) => [o.returnGid, o.census, o.refused])).toEqual([
      [R(11), "outside-census", []],
      [R(22), "outside-census", []],
    ]);
  });

  it("refuses a return not DECLINED live, on another order, not found or unreadable — every entry is read and reported", async () => {
    const { parseDeclinedList, verifyDeclined } = await mod();
    const parsed = parseDeclinedList(tsv(line(1, 11), line(2, 22), line(3, 33), line(4, 44), line(5, 55)));
    if (!parsed.ok) throw new Error("fixture");
    live = {
      [R(11)]: { status: "OPEN", orderGid: O(1) },
      [R(22)]: { status: "DECLINED", orderGid: O(9) },
      [R(44)]: "unreadable",
      [R(55)]: { status: "DECLINED", orderGid: O(5) },
    };
    const report = await verifyDeclined(providers, parsed.entries);
    expect(report.ok).toBe(false);
    expect(report.outcomes.map((o) => o.refused)).toEqual([
      ["not-declined:OPEN"],
      [`other-order:${O(9)}`],
      ["not-found"],
      ["unreadable:HTTP 502"],
      [],
    ]);
  });

  it("reconciles with the capture: an order in the census must be captured with the return DECLINED, disposed only declined-request", async () => {
    const { parseDeclinedList, verifyDeclined } = await mod();
    const parsed = parseDeclinedList(tsv(line(1, 11), line(2, 22), line(3, 33), line(4, 44), line(5, 55)));
    if (!parsed.ok) throw new Error("fixture");
    for (const [o, r] of [[1, 11], [2, 22], [3, 33], [4, 44], [5, 55]]) live[R(r)] = { status: "DECLINED", orderGid: O(o) };
    // Every order has return state (a label): all five are in the census.
    for (const o of ["1", "2", "3", "4", "5"]) {
      await q(`INSERT INTO orders (id, order_number) VALUES ($1, $2)`, [o, `#${o}`]);
      await q(`INSERT INTO return_labels (order_id, tracking_number, pdf_base64) VALUES ($1, $2, 'x')`, [o, `PQ${o}`]);
    }
    const capture = async (orderId: string, returns: Array<[string, string]>) => {
      await q(`INSERT INTO cutover_evidence (order_id, subject_kind, subject_id, payload) VALUES ($1, 'order_returns', $1, '{}')`, [orderId]);
      for (const [gid, status] of returns) {
        await q(`INSERT INTO cutover_evidence (order_id, subject_kind, subject_id, payload) VALUES ($1, 'shopify_return', $2, $3::jsonb)`, [
          orderId, gid, JSON.stringify({ status, lines: [] }),
        ]);
      }
    };
    // The row as the disposition writer leaves it (its decision-file FK is not this test's subject).
    const disposed = async (orderId: string, gid: string, disposition: string) => {
      await q(`ALTER TABLE parcel_dispositions DISABLE TRIGGER ALL`);
      await q(`INSERT INTO parcel_dispositions (decision_id, decision, order_id, subject_kind, subject_id, disposition, decided_by, evidence)
               VALUES (gen_random_uuid(), '{}', $1, 'shopify_return', $2, $3, 'santi', '{}')`, [orderId, gid, disposition]);
      await q(`ALTER TABLE parcel_dispositions ENABLE TRIGGER ALL`);
    };
    // 1: captured DECLINED and disposed declined-request — fine.
    await capture("1", [[R(11), "DECLINED"]]);
    await disposed("1", R(11), "declined-request");
    // 2: in the census, never captured.
    // 3: captured, but this return is missing from its capture.
    await capture("3", []);
    // 4: captured with another status.
    await capture("4", [[R(44), "OPEN"]]);
    // 5: captured DECLINED but disposed as something else.
    await capture("5", [[R(55), "DECLINED"]]);
    await disposed("5", R(55), "never-shipped");
    const report = await verifyDeclined(providers, parsed.entries);
    expect(report.ok).toBe(false);
    expect(report.outcomes.map((o) => [o.census, o.refused])).toEqual([
      ["captured", []],
      ["in-census", ["in-census-not-captured"]],
      ["in-census", ["captured-return-missing"]],
      ["captured", ["captured-not-declined:OPEN"]],
      ["captured", ["disposed-as:never-shipped"]],
    ]);
  });

  it("the cutoff stage also requires each captured listed return DISPOSED declined-request; a capture marker without the return is refused outside the census too", async () => {
    const { parseDeclinedList, verifyDeclined } = await mod();
    const parsed = parseDeclinedList(tsv(line(6, 66), line(7, 77), line(8, 88)));
    if (!parsed.ok) throw new Error("fixture");
    for (const [o, r] of [[6, 66], [7, 77], [8, 88]]) live[R(r)] = { status: "DECLINED", orderGid: O(o) };
    for (const o of ["6", "7"]) {
      await q(`INSERT INTO orders (id, order_number) VALUES ($1, $2)`, [o, `#${o}`]);
      await q(`INSERT INTO return_labels (order_id, tracking_number, pdf_base64) VALUES ($1, $2, 'x')`, [o, `PQ${o}`]);
    }
    await q(`INSERT INTO orders (id, order_number) VALUES ('8', '#8')`);
    const marker = (o: string) => q(`INSERT INTO cutover_evidence (order_id, subject_kind, subject_id, payload) VALUES ($1, 'order_returns', $1, '{}')`, [o]);
    // 6: captured DECLINED, not disposed yet. 7: captured DECLINED and disposed declined-request.
    for (const [o, r] of [["6", R(66)], ["7", R(77)]]) {
      await marker(o);
      await q(`INSERT INTO cutover_evidence (order_id, subject_kind, subject_id, payload) VALUES ($1, 'shopify_return', $2, '{"status":"DECLINED"}')`, [o, r]);
    }
    await q(`ALTER TABLE parcel_dispositions DISABLE TRIGGER ALL`);
    await q(`INSERT INTO parcel_dispositions (decision_id, decision, order_id, subject_kind, subject_id, disposition, decided_by, evidence)
             VALUES (gen_random_uuid(), '{}', '7', 'shopify_return', $1, 'declined-request', 'santi', '{}')`, [R(77)]);
    await q(`ALTER TABLE parcel_dispositions ENABLE TRIGGER ALL`);
    // 8: outside the census (no return state), yet its capture marker exists without the return.
    await marker("8");
    const early = await verifyDeclined(providers, parsed.entries, "evidence");
    expect(early.outcomes.map((o) => [o.census, o.refused])).toEqual([
      ["captured", []],
      ["captured", []],
      ["outside-census", ["captured-return-missing"]],
    ]);
    const cutoff = await verifyDeclined(providers, parsed.entries, "cutoff");
    expect(cutoff).toMatchObject({ ok: false, stage: "cutoff" });
    expect(cutoff.outcomes.map((o) => o.refused)).toEqual([["not-disposed"], [], ["captured-return-missing"]]);
  });

  it("Codex P2-2: a capture without its order's marker, and a disposition recorded under another order, are refused", async () => {
    const { parseDeclinedList, verifyDeclined } = await mod();
    const parsed = parseDeclinedList(tsv(line(1, 11), line(2, 22)));
    if (!parsed.ok) throw new Error("fixture");
    live = { [R(11)]: { status: "DECLINED", orderGid: O(1) }, [R(22)]: { status: "DECLINED", orderGid: O(2) } };
    for (const o of ["1", "2"]) {
      await q(`INSERT INTO orders (id, order_number) VALUES ($1, $2)`, [o, `#${o}`]);
      await q(`INSERT INTO return_labels (order_id, tracking_number, pdf_base64) VALUES ($1, $2, 'x')`, [o, `PQ${o}`]);
      await q(`INSERT INTO cutover_evidence (order_id, subject_kind, subject_id, payload) VALUES ($1, 'shopify_return', $2, '{"status":"DECLINED"}')`, [o, R(Number(o) * 11)]);
    }
    // 1: its return captured, the order's capture marker absent. 2: marked, disposed declined-request under order 9.
    await q(`INSERT INTO cutover_evidence (order_id, subject_kind, subject_id, payload) VALUES ('2', 'order_returns', '2', '{}')`);
    await q(`ALTER TABLE parcel_dispositions DISABLE TRIGGER ALL`);
    await q(`INSERT INTO parcel_dispositions (decision_id, decision, order_id, subject_kind, subject_id, disposition, decided_by, evidence)
             VALUES (gen_random_uuid(), '{}', '9', 'shopify_return', $1, 'declined-request', 'santi', '{}')`, [R(22)]);
    await q(`ALTER TABLE parcel_dispositions ENABLE TRIGGER ALL`);
    const report = await verifyDeclined(providers, parsed.entries, "cutoff");
    expect(report.outcomes.map((o) => o.refused)).toEqual([["in-census-not-captured", "not-disposed"], ["disposed-under-other-order:9"]]);
  });

  it("an answer for another return is refused (other-return)", async () => {
    const { parseDeclinedList, verifyDeclined } = await mod();
    const parsed = parseDeclinedList(tsv(line(1, 11)));
    if (!parsed.ok) throw new Error("fixture");
    const wrongId = { returnById: async () => ({ ok: true as const, value: { returnGid: R(12), status: "DECLINED", orderGid: O(1) } }) };
    expect((await verifyDeclined(wrongId, parsed.entries)).outcomes[0].refused).toEqual([`other-return:${R(12)}`]);
  });

  it("a listed return captured under ANOTHER order is refused", async () => {
    const { parseDeclinedList, verifyDeclined } = await mod();
    const parsed = parseDeclinedList(tsv(line(1, 11)));
    if (!parsed.ok) throw new Error("fixture");
    live[R(11)] = { status: "DECLINED", orderGid: O(1) };
    await q(`INSERT INTO cutover_evidence (order_id, subject_kind, subject_id, payload) VALUES ('7', 'shopify_return', $1, '{"status":"DECLINED"}')`, [R(11)]);
    const report = await verifyDeclined(providers, parsed.entries);
    expect(report.outcomes[0].refused).toEqual(["captured-under-other-order:7"]);
  });
});

describe("cutover-registrations --phase declined (the runbook's CLI)", () => {
  const run = async (argv: string[]) => (await import("@/lib/parcels/cutoverRegistrationsCli")).runCutoverScript(argv, sys as any, providers as any);
  const file = (text: string) => {
    const dir = mkdtempSync(join(tmpdir(), "declined-"));
    const path = join(dir, "declined.tsv");
    writeFileSync(path, text);
    return { path, dir };
  };

  it("needs the list and its pinned sha256; another file's bytes are refused before any read", async () => {
    const text = tsv(line(1, 11));
    const { path } = file(text);
    let reads = 0;
    const counting = { returnById: async (g: string) => (reads++, providers.returnById(g)) };
    const runWith = async (argv: string[]) => (await import("@/lib/parcels/cutoverRegistrationsCli")).runCutoverScript(argv, sys as any, counting as any);
    expect((await runWith(["--phase", "declined", "--list", path])).exitCode).toBe(1);
    const wrong = await runWith(["--phase", "declined", "--list", path, "--sha256", sha(text + "x")]);
    expect(wrong.exitCode).toBe(1);
    expect(wrong.errors.join(" ")).toMatch(/sha256/);
    expect((await runWith(["--phase", "declined", "--list", path, "--sha256", sha(text), "--write"])).exitCode).toBe(1);
    expect((await runWith(["--phase", "declined", "--list", path, "--sha256", sha(text), "--order", "1"])).exitCode).toBe(1);
    expect((await runWith(["--phase", "declined", "--list", path, "--sha256", sha(text), "--order", ""])).exitCode).toBe(1);
    expect(reads).toBe(0);
  });

  it("exit 0 when every return is verified, exit 1 on any refusal; the JSON report names the file, its sha and every outcome", async () => {
    const text = tsv(line(1, 11), line(2, 22));
    const { path, dir } = file(text);
    live = { [R(11)]: { status: "DECLINED", orderGid: O(1) }, [R(22)]: { status: "DECLINED", orderGid: O(2) } };
    const json = join(dir, "declined.json");
    const ok = await run(["--phase", "declined", "--list", path, "--sha256", sha(text), "--json", json]);
    expect(ok.exitCode).toBe(0);
    const report = JSON.parse(readFileSync(json, "utf8"));
    expect(report).toMatchObject({ file: path, sha256: sha(text), ok: true });
    expect(report.outcomes).toHaveLength(2);
    live[R(22)] = { status: "OPEN", orderGid: O(2) };
    const failed = await run(["--phase", "declined", "--list", path, "--sha256", sha(text)]);
    expect(failed.exitCode).toBe(1);
    expect(failed.lines.join("\n")).toMatch(/not-declined:OPEN/);
    // The cutoff stage runs the same pinned list (nothing captured here, so nothing to be disposed).
    live[R(22)] = { status: "DECLINED", orderGid: O(2) };
    const cutoff = await run(["--phase", "declined-cutoff", "--list", path, "--sha256", sha(text), "--json", json]);
    expect(cutoff.exitCode).toBe(0);
    expect(JSON.parse(readFileSync(json, "utf8"))).toMatchObject({ phase: "declined-cutoff", stage: "cutoff", ok: true });
  });
});
