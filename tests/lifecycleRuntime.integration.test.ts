import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// F4-1 T8, layer "runtime" (F4 breakdown B6): the REAL `returnLifecycle` run
// by the REAL Workflow runtime — in-process, through the official
// @workflow/vitest plugin (a Local World per test file) — with its real steps,
// the real effect engine and the real 0017 SQL on PGlite. Only the edges are
// fakes: the Postgres driver package (tests/support/neonOverPglite.ts) and the
// four providers at their transport (tests/support/fakeProviders.ts).
//
// What only the runtime can show: one run per `submission:<id>:g<n>` token, a
// new run after one ends, a FatalError never retried, the start Hook keeping a
// wake sent before the run opened it, `sleep()` on absolute deadlines, and
// every way the body stops.

const db = await vi.hoisted(async () => {
  const { settlementDatabase } = await import("./support/settlementDb");
  return settlementDatabase();
});
const providers = await vi.hoisted(async () => (await import("./support/fakeProviders")).fakeProviders());
const taps = vi.hoisted(() => [] as import("./support/neonOverPglite").StatementTap[]);

vi.mock("@neondatabase/serverless", async (importOriginal) => ({
  // Every real export (NeonDbError, which lib/describeError.ts matches on); only `neon` is replaced.
  ...(await importOriginal<object>()),
  ...(await import("./support/neonOverPglite")).neonOver(() => db, taps),
}));
vi.mock("drizzle-orm/neon-http", async () => (await import("./support/neonOverPglite")).neonHttpOver(() => db));
vi.mock("axios", async (importOriginal) => {
  const actual = (await importOriginal<any>()).default;
  return {
    default: {
      ...actual,
      isAxiosError: actual.isAxiosError,
      post: (url: string, body: unknown) => providers.post(url, body),
      request: (config: any) => providers.request(config),
    },
  };
});
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  cache: (fn: unknown) => fn,
}));

import { getRun, resumeHook, start } from "workflow/api";
import { HookConflictError } from "workflow/errors";
import { getWorld } from "workflow/runtime";
import { waitForSleep } from "@workflow/vitest";
import { hydrateResourceIO, observabilityRevivers } from "workflow/observability";
import { returnLifecycle } from "@/workflows/returnLifecycle";
import { DOMESTIC_APPROVAL_KEY, lifecycleToken, type LaneMethod } from "@/lib/lifecycle/lanes";
import { advanceGeneration, startEffectDispatch, startLifecycle, wakeLifecycle } from "@/lib/lifecycle/run";
import { confirmTrackingAttempt, submitTrackingAttempt } from "@/lib/selfTracking";
import type { VerifiedSubmission } from "@/lib/server/identity";
import { lifecycleCandidates, recoverLifecycles } from "@/lib/lifecycle/recovery";
import { resolveEffect } from "@/lib/lifecycle/resolveEffect";
import { systemTarget } from "@/lib/server/identity";
import { processingSubmission } from "./support/lifecycleFixture";
import { vid } from "./support/verified";

const KEYS = {
  SHOPIFY_ADMIN_TOKEN: "shpat_test",
  SHOPIFY_SHOP_URL: "https://shop.invalid",
  USERNAME_CORREOS: "correos-user",
  PASSWORD_CORREOS: "correos-pass",
  CODIGO_ETIQUETADOR_CORREOS: "LBL1",
  AMPHORA_API_KEY: "amphora-key",
  AMPHORA_TENANT_ID: "Shameless",
  POSTMARK_SERVER_TOKEN: "pm-token",
  NEXT_PUBLIC_APP_URL: "https://returns.example",
};
Object.assign(process.env, KEYS);

const q = async (text: string, params: any[] = []) => (await db.pg.query<any>(text, params)).rows;
const realFetch = globalThis.fetch;
const ORDER = "100";
const job = vid(ORDER);
const mint = (orderId: string) => vid(orderId);
const DAY = 24 * 3600 * 1000;

/** Every event of a run, with its data. */
async function events(runId: string): Promise<any[]> {
  const all: any[] = [];
  let cursor: string | null = null;
  do {
    const page: any = await (await getWorld()).events.list({
      runId,
      pagination: { limit: 1000, ...(cursor ? { cursor } : {}) },
      resolveData: "all",
    } as any);
    all.push(...page.data);
    cursor = page.hasMore ? page.cursor : null;
  } while (cursor);
  return all;
}
const ofType = (all: any[], type: string) => all.filter((e) => e.eventType === type);
/** The events of the step named `name` (the wrapper in workflows/returnLifecycle.ts; steps run inline, so `step_started` names them). */
function stepEvents(all: any[], name: string) {
  const ids = new Set(
    all
      .filter((e) => ["step_created", "step_started"].includes(e.eventType) && String(e.eventData?.stepName ?? "").endsWith(`//${name}`))
      .map((e) => e.correlationId)
  );
  return all.filter((e) => ids.has(e.correlationId));
}

async function lifecycle(method: LaneMethod, opts: { preregister?: boolean } = {}) {
  if (opts.preregister === false) process.env.AMPHORA_DOMESTIC_PREREGISTER = "off";
  else delete process.env.AMPHORA_DOMESTIC_PREREGISTER;
  return processingSubmission(q, ORDER, method);
}
const submission = async (id: string) => (await q(`SELECT * FROM return_submissions WHERE id = $1`, [id]))[0];
const effects = async () =>
  q(`SELECT id, kind, command_key, state, last_error, generation FROM shipment_effects ORDER BY seq NULLS LAST, created_at`);
const alerts = async () => (await q(`SELECT dedupe_key FROM ops_alerts ORDER BY dedupe_key`)).map((r) => String(r.dedupe_key));
/** Move the submission's intent back in time (deadlines and recovery's grace count from it). */
const processingAgo = (id: string, ms: number) =>
  q(`UPDATE return_submissions SET processing_at = now() - make_interval(secs => $2) WHERE id = $1`, [id, ms / 1000]);
const processingAt = async (id: string) => new Date((await submission(id)).processing_at).getTime();

/**
 * The customer's submit through the real writer (lib/selfTracking.ts). A
 * verified attempt follows the producer contract: commit (attempt + its
 * approval effect), then start the unplanned-effect executor.
 */
async function verifiedAttempt(sub: VerifiedSubmission, state: "submitted" | "verified" = "verified") {
  const out = await submitTrackingAttempt(sub, {
    carrier: "NACEX",
    number: "NX9",
    carrierUrl: "https://nacex.example/NX9",
    carrierOption: "NACEX",
    autoCheck: false,
    verifiedBy: state === "verified" ? "carrier:nacex" : null,
    why: state === "verified" ? null : "NACEX did not answer our check",
    orderNumber: "#1",
    email: "c@example.com",
    dashboardLink: "https://dash",
  });
  if (out.kind === "refused") throw new Error(out.reason);
  if (out.kind === "verified") await startEffectDispatch(job, out.approveEffectId);
  return out.attemptId;
}
/** Ops confirms the attempt (committed), then the executor is started. */
async function verify(attemptId: string) {
  const out = await confirmTrackingAttempt(job, attemptId, "ops");
  if (out.kind !== "confirmed") throw new Error(out.reason);
  await startEffectDispatch(job, out.approveEffectId);
}
/** The approval, sent by the executor (not the lifecycle run), reaches `confirmed`. */
const approvalConfirmed = (attemptId: string) =>
  vi.waitFor(
    async () => expect((await effects()).find((e) => e.kind === "amphora_approve")).toMatchObject({ command_key: attemptId, state: "confirmed" }),
    { timeout: 15_000 }
  );

async function begin(submissionId: string, generation: number) {
  const { runId } = await startLifecycle(job, submissionId, generation);
  return getRun(runId);
}

/**
 * W1: the body is parked on its tracking hook — its LAST Postgres read of the
 * wait (the third `selfWaitState`: at the start, after the reminder, after the
 * alert) has completed with nothing verified, so only the hook can end it.
 * `waitForHook` cannot say this: a start Hook exists from the run's admission
 * (workflow docs, start.mdx), long before the body reaches its wait. Read from
 * the run's own event log, hydrated with the SDK's observability helper.
 */
async function parkedOnTracking(runId: string) {
  await vi.waitFor(
    async () => {
      const reads = stepEvents(await events(runId), "selfWaitState").filter((e) => e.eventType === "step_completed");
      expect(reads).toHaveLength(3);
      const last: any = hydrateResourceIO(reads[2], observabilityRevivers);
      expect(last.eventData.result).toMatchObject({ verifiedAttemptId: null });
    },
    { timeout: 30_000, interval: 50 }
  );
}

beforeAll(async () => {
  await db.ready;
  vi.stubGlobal("fetch", (url: unknown, init?: any) =>
    String(url).startsWith("https://shop.invalid") ? providers.fetch(url, init) : realFetch(url as any, init)
  );
});
afterAll(() => {
  vi.unstubAllGlobals();
});
beforeEach(async () => {
  // W1: no run a test left behind — a lifecycle run, or an effect executor
  // started by the test or by a run — may act on the next test's rows. Every
  // run in the test world is ended before the rows are reset. Cancelling does
  // not stop a step already queued or executing (workflow docs,
  // foundations/cancellation.mdx: "Steps that are currently executing will
  // run to completion"), so an executor — one step, it always ends — is
  // awaited; a lifecycle run, parked on its sleep or tracking hook, is
  // cancelled.
  const world = await getWorld();
  let cursor: string | null = null;
  do {
    const page: any = await world.runs.list({ pagination: { limit: 100, ...(cursor ? { cursor } : {}) } } as any);
    for (const { runId } of page.data) {
      const run = getRun(runId);
      if (["completed", "failed", "cancelled"].includes(await run.status)) continue;
      if (String(await run.workflowName).endsWith("//effectDispatch")) await run.returnValue.catch(() => undefined);
      else await run.cancel();
    }
    cursor = page.hasMore ? page.cursor : null;
  } while (cursor);
  taps.length = 0;
  await db.reset();
  providers.reset();
  Object.assign(process.env, KEYS);
});

describe("(a) one run per generation token", () => {
  it("a duplicate start with the same submission:<id>:g<n> token is the same run (HookConflictError → its id, recorded once)", async () => {
    const { sub, generation } = await lifecycle("SELF");

    const first = await startLifecycle(job, sub.id, generation);
    const second = await startLifecycle(job, sub.id, generation);

    expect(second).toEqual({ runId: first.runId, recorded: true });
    expect((await submission(sub.id)).workflow_run_id).toBe(first.runId);
    // The SDK itself: the duplicate never became a run, it names the owner.
    const raw = await start(returnLifecycle, [{ submissionId: sub.id, orderId: ORDER, generation }], {
      experimental_hook: { token: lifecycleToken(sub.id, generation) },
    }).catch((e) => e);
    expect(HookConflictError.is(raw)).toBe(true);
    expect(raw.conflictingRunId).toBe(first.runId);

    // One run did the work, once: it is now waiting for the customer's tracking.
    await waitForSleep(getRun(first.runId));
    const runs = (await (await getWorld()).runs.list({ pagination: { limit: 100 } } as any)).data;
    expect(runs.map((r: any) => r.runId)).toEqual([first.runId]);
    expect(providers.count("shopify", "CreateReturn")).toBe(1);
    expect(providers.count("amphora", "create")).toBe(1);
    expect(providers.count("postmark", "instructions")).toBe(1);
  });
});

describe("(b, c) an ended run, the next generation, and a FatalError", () => {
  it("a run that ends on a FatalError (service not configured) is not retried; recovery advances n→n+1 and the new run finishes the work once", async () => {
    const { sub, generation } = await lifecycle("AMPHORA");
    delete process.env.POSTMARK_SERVER_TOKEN;

    const g0 = await begin(sub.id, generation);
    await expect(g0.returnValue).rejects.toThrow(/not-configured:postmark/);
    expect(await g0.status).toBe("failed");
    // (c) FatalError: the failing step ran ONCE — no retry, no backoff.
    const all = await events(g0.runId);
    expect(ofType(all, "step_retrying")).toEqual([]);
    const failed = ofType(all, "step_failed");
    expect(failed).toHaveLength(1);
    expect(all.filter((e) => e.correlationId === failed[0].correlationId && e.eventType === "step_started")).toHaveLength(1);
    expect((await effects()).find((e) => e.kind === "notify")).toMatchObject({ state: "undispatched", last_error: "not-configured:postmark" });

    // Configured again, and past the grace: recovery sees the ended run.
    process.env.POSTMARK_SERVER_TOKEN = KEYS.POSTMARK_SERVER_TOKEN;
    await processingAgo(sub.id, 3 * 60_000);
    const report = await recoverLifecycles(mint, { deadline: Date.now() + 30_000 });
    expect(report.started).toEqual([{ submission: sub.id, generation: generation + 1 }]);

    const row = await submission(sub.id);
    expect(row.lifecycle_generation).toBe(generation + 1);
    expect(row.workflow_run_id).not.toBe(g0.runId);
    expect(await getRun(row.workflow_run_id).returnValue).toEqual({ done: true });

    // Every provider call happened exactly once across both generations.
    expect(providers.count("shopify", "CreateReturn")).toBe(1);
    expect(providers.count("amphora", "create")).toBe(1);
    expect(providers.count("postmark", "collection")).toBe(1);
    expect((await effects()).map((e) => e.state)).toEqual(["confirmed", "confirmed", "confirmed"]);
    expect(await lifecycleCandidates(10)).toEqual([]);
  });

  it("once the generation moved on, a run of the OLD generation cannot claim: FatalError, no send, no retry", async () => {
    const { sub, generation } = await lifecycle("AMPHORA");
    delete process.env.POSTMARK_SERVER_TOKEN;
    const g0 = await begin(sub.id, generation);
    await expect(g0.returnValue).rejects.toThrow();
    process.env.POSTMARK_SERVER_TOKEN = KEYS.POSTMARK_SERVER_TOKEN;

    // Recovery's own move for an ended run (lib/lifecycle/recovery.ts).
    expect(await advanceGeneration(job, sub.id, generation)).toBe(generation + 1);

    // The old generation's code is still alive somewhere (a late step, a
    // redelivered message): its token was released when its run ended, so a
    // run of generation n is admitted — and it can no longer claim.
    const stale = await start(returnLifecycle, [{ submissionId: sub.id, orderId: ORDER, generation }], {
      experimental_hook: { token: lifecycleToken(sub.id, generation) },
    });
    await expect(stale.returnValue).rejects.toThrow(new RegExp(`generation ${generation} no longer owns submission ${sub.id}`));
    expect(providers.count("postmark")).toBe(0);
    const attempts = stepEvents(await events(stale.runId), "runPlanned").filter((e) => e.eventType === "step_retrying");
    expect(attempts).toEqual([]);
    expect((await effects()).find((e) => e.kind === "notify")).toMatchObject({ state: "undispatched" });

    // The current generation does it, once.
    await processingAgo(sub.id, 3 * 60_000);
    expect((await recoverLifecycles(mint, { deadline: Date.now() + 30_000 })).started).toEqual([
      { submission: sub.id, generation: generation + 1 },
    ]);
    const current = (await submission(sub.id)).workflow_run_id;
    expect(await getRun(current).returnValue).toEqual({ done: true });
    expect(providers.count("postmark", "collection")).toBe(1);
    expect((await effects()).find((e) => e.kind === "notify")).toMatchObject({ state: "confirmed", generation: generation + 1 });
  });
});

describe("(d) SELF: the tracking wait", () => {
  it("a verified attempt already in Postgres ends the wait at once (no sleep, no hook payload); the executor approves once Amphora's ticket exists", async () => {
    const { sub, generation } = await lifecycle("SELF");
    // Verified before the run created the Amphora ticket: the executor's
    // approval waits on its prerequisite (F4-2 T2) instead of failing.
    const attempt = await verifiedAttempt(sub);
    await vi.waitFor(async () =>
      expect((await effects()).find((e) => e.kind === "amphora_approve")).toMatchObject({ state: "undispatched" })
    );
    expect(providers.count("amphora", "approve")).toBe(0);

    const run = await begin(sub.id, generation);
    expect(await run.returnValue).toEqual({ done: true });

    const all = await events(run.runId);
    expect(ofType(all, "wait_created")).toEqual([]);
    expect(ofType(all, "hook_received")).toEqual([]);
    // The run confirmed amphora_create and woke the waiting approval.
    await approvalConfirmed(attempt);
    expect(providers.sent.filter((s) => s.op === "approve").map((s) => s.body.carrier_data)).toEqual([
      { carrier: "NACEX", carrier_number: "NX9", carrier_url: "https://nacex.example/NX9" },
    ]);
    expect(providers.count("postmark", "reminder")).toBe(0);
  });

  it("a wake resumed BEFORE the run opened its start Hook is kept and delivered to the wait (start-hook buffering)", async () => {
    const { sub, generation } = await lifecycle("SELF");
    const attempt = await verifiedAttempt(sub, "submitted");
    // The run's last Postgres read of the wait (selfWaitState) finds nothing
    // verified; the decision commits right after it — so only the hook's
    // payload can tell this run.
    taps.push({ match: (text) => text.includes("verified_attempt_id"), run: async () => void (await verify(attempt)) });

    const { runId } = await startLifecycle(job, sub.id, generation);
    await resumeHook(lifecycleToken(sub.id, generation), { attemptId: attempt });
    const run = getRun(runId);
    expect(await run.returnValue).toEqual({ done: true });

    const all = await events(runId);
    const received = ofType(all, "hook_received");
    expect(received).toHaveLength(1);
    // Received before the body reached its wait (it was still booking): the
    // start Hook held the payload until the body awaited it.
    const firstWaitRead = all.findIndex((e) => e.eventType === "step_started" && String(e.eventData?.stepName).endsWith("//selfWaitState"));
    expect(firstWaitRead).toBeGreaterThan(-1);
    expect(all.indexOf(received[0])).toBeLessThan(firstWaitRead);
    await approvalConfirmed(attempt);
    expect(providers.count("amphora", "approve")).toBe(1);
  });

  it("reminder at processing_at + 3 d and alert at + 10 d, as absolute deadlines; then the wake ends the run and the executor approves once", async () => {
    const { sub, generation } = await lifecycle("SELF");
    await processingAgo(sub.id, 3600_000);
    const at = await processingAt(sub.id);

    const run = await begin(sub.id, generation);
    const reminderSleep = await waitForSleep(run);
    let waits = ofType(await events(run.runId), "wait_created");
    expect(waits.map((w) => new Date(w.eventData.resumeAt).getTime())).toEqual([at + 3 * DAY]);
    expect(providers.count("postmark", "reminder")).toBe(0);

    await run.wakeUp({ correlationIds: [reminderSleep] });
    const alertSleep = await waitForSleep(run);
    waits = ofType(await events(run.runId), "wait_created");
    expect(waits.map((w) => new Date(w.eventData.resumeAt).getTime())).toEqual([at + 3 * DAY, at + 10 * DAY]);
    expect(providers.count("postmark", "reminder")).toBe(1);
    expect(await alerts()).not.toContain(`self-no-tracking:${sub.id}`);

    await run.wakeUp({ correlationIds: [alertSleep] });
    await parkedOnTracking(run.runId);
    await vi.waitFor(async () => expect(await alerts()).toContain(`self-no-tracking:${sub.id}`));

    // The producer contract: commit verified, start the executor, then wake (lib/lifecycle/run.ts).
    const attempt = await verifiedAttempt(sub);
    expect(await wakeLifecycle(job, sub.id, attempt)).toEqual({ woken: true, generation });
    expect(await run.returnValue).toEqual({ done: true });
    await approvalConfirmed(attempt);
    expect(providers.count("amphora", "approve")).toBe(1);
    expect(providers.count("postmark", "reminder")).toBe(1);
  });

  it("a run RESTARTED after the reminder deadline passed sends it at once — no sleep on a past date — and sleeps only to the alert", async () => {
    const { sub, generation } = await lifecycle("SELF");
    await processingAgo(sub.id, 3600_000);
    const g0 = await begin(sub.id, generation);
    await waitForSleep(g0);
    await g0.cancel(); // the run ended (a crash, a redeploy): recovery owns it

    // Four days later, recovery starts the next generation.
    await processingAgo(sub.id, 4 * DAY);
    const at = await processingAt(sub.id);
    expect((await recoverLifecycles(mint, { deadline: Date.now() + 30_000 })).started).toEqual([
      { submission: sub.id, generation: generation + 1 },
    ]);
    const g1 = getRun((await submission(sub.id)).workflow_run_id);
    await waitForSleep(g1);

    const waits = ofType(await events(g1.runId), "wait_created");
    expect(waits.map((w) => new Date(w.eventData.resumeAt).getTime())).toEqual([at + 10 * DAY]);
    expect(providers.count("postmark", "reminder")).toBe(1);
    // The work g0 had done is not redone.
    expect(providers.count("amphora", "create")).toBe(1);
    expect(providers.count("postmark", "instructions")).toBe(1);
  });

  it("past both deadlines: reminder and alert with no sleep at all, then the run waits on its hook; a duplicate wake is harmless", async () => {
    const { sub, generation } = await lifecycle("SELF");
    await processingAgo(sub.id, 12 * DAY);

    const run = await begin(sub.id, generation);
    await parkedOnTracking(run.runId);
    await vi.waitFor(async () => expect(await alerts()).toContain(`self-no-tracking:${sub.id}`));
    expect(ofType(await events(run.runId), "wait_created")).toEqual([]);
    expect(providers.count("postmark", "reminder")).toBe(1);

    const attempt = await verifiedAttempt(sub);
    expect((await wakeLifecycle(job, sub.id, attempt)).woken).toBe(true);
    // A second producer (or recovery's re-wake) sends the same wake again.
    await wakeLifecycle(job, sub.id, attempt).catch(() => undefined);
    expect(await run.returnValue).toEqual({ done: true });
    await approvalConfirmed(attempt);

    expect(providers.count("amphora", "approve")).toBe(1);
    expect((await effects()).filter((e) => e.kind === "amphora_approve")).toHaveLength(1);
    // After the run ended, a wake finds no run: success, nothing to deliver.
    expect(await wakeLifecycle(job, sub.id, attempt)).toEqual({ woken: false, generation });
  });
});

describe("(e) every way the body stops", () => {
  it("unknown: an ambiguous provider answer stops the run; nothing downstream is sent; recovery does not restart it", async () => {
    const { sub, generation } = await lifecycle("CORREOS");
    providers.behaviour.postmarkStatus = 503;

    const run = await begin(sub.id, generation);
    expect(await run.returnValue).toEqual({ stopped: "notify unknown" });

    expect((await effects()).map((e) => [e.kind, e.state])).toEqual([
      ["shopify_return", "confirmed"],
      ["correos_label", "confirmed"],
      ["notify", "unknown"],
      ["amphora_create", "undispatched"],
      ["amphora_approve", "undispatched"],
    ]);
    expect(providers.count("amphora")).toBe(0);
    expect((await alerts()).some((k) => k.startsWith("effect-unknown:"))).toBe(true);
    await processingAgo(sub.id, 3 * 60_000);
    expect(await lifecycleCandidates(10)).toEqual([]);
  });

  it("(T9.5 c) a SKU that does not resolve: the agreement is refused before the Shopify return — nothing is sent anywhere", async () => {
    const { sub, generation } = await lifecycle("AMPHORA");
    providers.behaviour.noSkus = true;

    const run = await begin(sub.id, generation);
    expect(await run.returnValue).toEqual({ stopped: expect.stringMatching(/^failed: .*resolves to no SKU/) });

    expect(providers.count("shopify", "CreateReturn")).toBe(0);
    expect(providers.count("amphora")).toBe(0);
    expect(providers.count("correos")).toBe(0);
    expect(providers.count("postmark")).toBe(0);
    expect((await effects()).find((e) => e.kind === "shopify_return")).toMatchObject({
      state: "refused",
      last_error: expect.stringMatching(/row \d+: variant \S+ resolves to no SKU/),
    });
    expect((await submission(sub.id)).state).toBe("failed");
    expect(await alerts()).toContain(`submission-failed:${sub.id}`);
  });

  it("rejected (not a notify): the provider's no stops the run with an alert", async () => {
    const { sub, generation } = await lifecycle("AMPHORA");
    providers.behaviour.amphoraCreateStatus = 422;

    const run = await begin(sub.id, generation);
    expect(await run.returnValue).toEqual({ stopped: "amphora_create rejected" });

    expect(providers.count("amphora", "create")).toBe(1);
    expect(providers.count("postmark")).toBe(0);
    // T9.4: the engine queued it with the rejection.
    const create = (await effects()).find((e) => e.kind === "amphora_create");
    expect(await alerts()).toContain(`effect-rejected:${create.id}`);
    // Not a shopify_return: no consequence — the Shopify return exists, the submission is not failed.
    expect((await submission(sub.id)).state).toBe("accepted");
    expect(await alerts()).not.toContain(`submission-failed:${sub.id}`);
  });

  it("rejected notify: the email is refused, ops hears, and the run carries on to the Amphora pre-registration", async () => {
    const { sub, generation } = await lifecycle("CORREOS");
    providers.behaviour.postmarkRefuses = true;

    const run = await begin(sub.id, generation);
    expect(await run.returnValue).toEqual({ done: true });

    expect((await effects()).map((e) => [e.kind, e.state])).toEqual([
      ["shopify_return", "confirmed"],
      ["correos_label", "confirmed"],
      ["notify", "rejected"],
      ["amphora_create", "confirmed"],
      ["amphora_approve", "confirmed"],
    ]);
    const label = (await effects()).find((e) => e.kind === "notify");
    expect((await alerts()).filter((k) => k.startsWith("effect-rejected:"))).toEqual([`effect-rejected:${label.id}`]);
    expect(providers.sent.find((s) => s.op === "approve")?.body.carrier_data).toMatchObject({
      carrier: "CORREOS",
      carrier_number: "PQ7700001",
    });
  });

  it("label missing: Correos registered the parcel with no PDF — the run stops before emailing; once a label is stored, recovery resumes it and the parcel is never booked again", async () => {
    const { sub, generation, shipmentId } = await lifecycle("CORREOS");
    providers.behaviour.correos = { pdf: false };

    const g0 = await begin(sub.id, generation);
    expect(await g0.returnValue).toEqual({ stopped: "label-missing" });
    expect(providers.count("postmark")).toBe(0);
    expect(providers.count("amphora")).toBe(0);
    await processingAgo(sub.id, 3 * 60_000);
    expect(await lifecycleCandidates(10)).toEqual([]);

    // Ops stores the label (re-downloaded from Correos for the SAME CodEnvio).
    await q(`INSERT INTO return_labels (order_id, tracking_number, pdf_base64, shipment_id, registration_id, created_at)
             VALUES ($1, 'PQ7700001', 'JVBERi0x', $2, (SELECT registration_id FROM return_shipments WHERE id = $2), now())`, [ORDER, shipmentId]);
    expect((await recoverLifecycles(mint, { deadline: Date.now() + 30_000 })).started).toEqual([
      { submission: sub.id, generation: generation + 1 },
    ]);
    const g1 = (await submission(sub.id)).workflow_run_id;
    expect(await getRun(g1).returnValue).toEqual({ done: true });

    expect(providers.count("correos")).toBe(1);
    expect(providers.count("postmark", "label")).toBe(1);
    expect(providers.count("amphora", "approve")).toBe(1);
    expect((await effects()).find((e) => e.kind === "amphora_approve")).toMatchObject({ command_key: DOMESTIC_APPROVAL_KEY, state: "confirmed" });
  });

  it("Shopify refuses the return (a REQUESTED return holds the lines): the submission fails with an alert and nothing is booked", async () => {
    const { sub, generation } = await lifecycle("CORREOS");
    providers.behaviour.shopifyRequested = true;

    const run = await begin(sub.id, generation);
    expect(await run.returnValue).toEqual({ stopped: "failed: shopify-request-open" });

    expect(await submission(sub.id)).toMatchObject({ state: "failed", failed_reason: "shopify-request-open" });
    expect(await alerts()).toContain(`submission-failed:${sub.id}`);
    expect(providers.count("shopify", "CreateReturn")).toBe(0);
    expect(providers.count("correos")).toBe(0);
    expect(providers.count("postmark")).toBe(0);
    await processingAgo(sub.id, 3 * 60_000);
    expect(await lifecycleCandidates(10)).toEqual([]);
  });

  it("OUR refusal of the Shopify return (the agreed lines are gone): the submission fails, alerted — never a redispatch (T9.4, R1-2/R1-8)", async () => {
    const { sub, generation } = await lifecycle("AMPHORA");
    providers.behaviour.shopifyLinesGone = true;

    const run = await begin(sub.id, generation);
    expect(await run.returnValue).toEqual({ stopped: expect.stringMatching(/^failed: /) });

    expect((await submission(sub.id)).state).toBe("failed");
    expect(await alerts()).toContain(`submission-failed:${sub.id}`);
    expect((await alerts()).some((k) => k.startsWith("effect-refused:"))).toBe(true);
    const bodies = (await q(`SELECT body FROM ops_alerts`)).map((r: any) => String(r.body));
    expect(bodies.some((b) => b.includes("--redispatch"))).toBe(false);
    expect(bodies.every((b) => b.includes("audited release (F4-2)"))).toBe(true);
    expect(providers.count("shopify", "CreateReturn")).toBe(0);
    await processingAgo(sub.id, 3 * 60_000);
    expect(await lifecycleCandidates(10)).toEqual([]);
  });
});

describe("(T9.5 f, R1-5) a lost Shopify answer, then an operator's confirmation: the FROZEN check is what is applied", () => {
  it.each([
    { lane: "CORREOS" as const, booking: true, sku: true },
    { lane: "AMPHORA" as const, booking: false, sku: true },
    { lane: "SELF" as const, booking: false, sku: true },
  ])("$lane: sl.sku and sh.booking come from the frozen request, every downstream effect books in full, no refundable read during adoption", async (c) => {
    const { sub, generation, shipmentId } = await lifecycle(c.lane);
    providers.behaviour.shopifyCreateLost = true;

    const g0 = await begin(sub.id, generation);
    expect(await g0.returnValue).toEqual({ stopped: "shopify_return unknown" });
    expect(providers.count("shopify", "CreateReturn")).toBe(1);
    const refundableReads = providers.count("shopify", "RefundableByFulfillmentLineItem");
    const skuReads = providers.count("shopify", "getVariantSkus");
    expect(refundableReads).toBe(1);

    // Ops sees the return in the Shopify admin and confirms it.
    const shopifyReturn = (await effects()).find((e) => e.kind === "shopify_return");
    expect(
      await resolveEffect(systemTarget("resolve-effect"), shopifyReturn.id, { verb: "confirmed", externalId: "gid://shopify/Return/1", by: "ops", evidence: "seen in admin" }, { write: true })
    ).toMatchObject({ ok: true, written: true });
    providers.behaviour.shopifyCreateLost = false;

    await processingAgo(sub.id, 3 * 60_000);
    expect((await recoverLifecycles(mint, { deadline: Date.now() + 30_000 })).started).toEqual([
      { submission: sub.id, generation: generation + 1 },
    ]);
    const g1 = getRun((await submission(sub.id)).workflow_run_id);
    if (c.lane === "SELF") await waitForSleep(g1);
    else expect(await g1.returnValue).toEqual({ done: true });

    // Adoption read the return by id and NEVER re-ran the live checks.
    expect(providers.count("shopify", "ReturnById")).toBe(1);
    expect(providers.count("shopify", "RefundableByFulfillmentLineItem")).toBe(refundableReads);
    expect(providers.count("shopify", "getVariantSkus")).toBe(skuReads);
    expect(providers.count("shopify", "CreateReturn")).toBe(1);
    expect((await submission(sub.id)).state).toBe("accepted");

    const lines = await q(`SELECT productsorder_id, sku, return_line_item_id FROM submission_lines WHERE submission_id = $1 ORDER BY 1`, [sub.id]);
    expect(lines.map((l) => l.sku)).toEqual(c.sku ? ["SKU-111", "SKU-222"] : [null, null]);
    expect(lines.every((l) => l.return_line_item_id)).toBe(true);
    const [sh] = await q(`SELECT booking FROM return_shipments WHERE id = $1`, [shipmentId]);
    if (c.booking) expect(sh.booking).toMatchObject({ sender: { zip: "28001" }, customsRequired: false, parcel: [{ quantity: 1 }, { quantity: 1 }] });
    else expect(sh.booking).toBeNull();

    // Every downstream effect booked in full: Amphora has BOTH SKUs; Correos labelled once.
    const create = providers.sent.find((x) => x.provider === "amphora" && x.op === "create");
    expect(create?.body.return_order.items).toEqual([{ sku: "SKU-111", quantity: 1 }, { sku: "SKU-222", quantity: 1 }]);
    expect(providers.count("correos")).toBe(c.lane === "CORREOS" ? 1 : 0);
  });
});

describe("(T9.7, F7) OUR refusal of a notify stops the run", () => {
  it("CORREOS with pre-registration, two labels on file: notify refused, the run stops — no Amphora call, amphora_approve never dispatched", async () => {
    const { sub, generation, shipmentId } = await lifecycle("CORREOS");
    // A label already on file for this shipment: Correos files a second one, so which to send is a human's call.
    await q(`INSERT INTO return_labels (order_id, tracking_number, pdf_base64, shipment_id, registration_id, created_at)
             VALUES ($1, 'PQ0000000', 'JVBERi0x', $2, (SELECT registration_id FROM return_shipments WHERE id = $2), now())`, [ORDER, shipmentId]);

    const run = await begin(sub.id, generation);
    expect(await run.returnValue).toEqual({ stopped: "notify refused" });

    expect((await effects()).map((e) => [e.kind, e.state])).toEqual([
      ["shopify_return", "confirmed"],
      ["correos_label", "confirmed"],
      ["notify", "refused"],
      ["amphora_create", "undispatched"],
      ["amphora_approve", "undispatched"],
    ]);
    expect(await q(`SELECT count(*)::int AS n FROM return_labels WHERE shipment_id = $1`, [shipmentId])).toEqual([{ n: 2 }]);
    expect(providers.count("amphora")).toBe(0);
    expect(providers.count("postmark")).toBe(0);
    const notify = (await effects()).find((e) => e.kind === "notify");
    expect(await alerts()).toContain(`effect-refused:${notify.id}`);
    expect((await submission(sub.id)).state).toBe("accepted");
  });
});
