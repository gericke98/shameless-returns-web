import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { changeableSelf, pendingRecord, weekdayIn } from "./support/methodChangeFixture";

// Change-method B2 section 7 (R3-4) on the REAL migrations (PGlite): the wake
// a committed change owes the SELF lifecycle. It is delivered after the
// commit and, if that fails, by lifecycle recovery whatever the submission's
// stage; `delivered_at` is set only once Workflow answered. The SELF wait
// ends when the lane is no longer SELF, and neither the reminder nor the
// day-10 alert fires for a return that is no longer self-shipped. Workflow's
// client API (resumeHook / start) and its runtime (createHook / sleep) are
// faked at their boundary.

process.env.AMPHORA_API_KEY = "amphora-key";
process.env.AMPHORA_TENANT_ID = "Shameless";
process.env.POSTMARK_SERVER_TOKEN = "pm-token";
process.env.NEXT_PUBLIC_APP_URL = "https://returns.example";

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
const wf = vi.hoisted(() => ({
  resumeHook: vi.fn(),
  start: vi.fn(async () => ({ runId: "run-x" })),
  /** The run's start Hook: each `then` registers the next awaiter (hooks.mdx). */
  awaiters: [] as Array<(v: unknown) => void>,
}));
vi.mock("workflow/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("workflow/api")>()),
  start: wf.start,
  getRun: () => ({ status: Promise.resolve("running") }),
  resumeHook: wf.resumeHook,
}));
vi.mock("workflow", async (importOriginal) => ({
  ...(await importOriginal<typeof import("workflow")>()),
  createHook: () => ({ then: (ok: (v: unknown) => void) => void wf.awaiters.push(ok) }),
  sleep: () => new Promise(() => undefined),
}));
const sent = vi.hoisted(() => ({ messages: [] as any[] }));
vi.mock("@/lib/server/postmark", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/postmark")>()),
  sendPostmark: async (m: any) => {
    sent.messages.push(m);
    return { kind: "accepted", messageId: "pm-1" };
  },
}));
vi.mock("@/lib/server/amphora", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/amphora")>()),
  getAmphoraReturnsByIds: async () => [pendingRecord("500")],
}));

import { HookNotFoundError } from "workflow/errors";
import { recoverLifecycles } from "@/lib/lifecycle/recovery";
import { reminderClaimGuard, selfNudge, selfWaitState } from "@/lib/lifecycle/steps";
import { lifecycleToken } from "@/lib/lifecycle/lanes";
import { systemTarget } from "@/lib/server/identity";
import { returnLifecycle } from "@/workflows/returnLifecycle";
import { vid } from "./support/verified";

const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;
const ORDER = "500";
const CHANGE = "dddddddd-0000-4000-8000-000000000001";
const mint = (o: string) => systemTarget(o, "test");

beforeAll(() => env.ready);
beforeEach(async () => {
  await env.reset();
  await q(`DELETE FROM ops_alerts`);
  wf.resumeHook.mockReset();
  wf.start.mockClear();
  wf.awaiters.length = 0;
  sent.messages.length = 0;
});

async function commitChange(fixture: { submissionId: string }, after?: (job: any, change: any) => Promise<void>) {
  const { requestMethodChange } = await import("@/lib/methodChange/request");
  const out: any = await requestMethodChange(
    vid,
    {
      changeId: CHANGE,
      submissionId: fixture.submissionId,
      requestedBy: "gateway:a1",
      request: {
        method: "AMPHORA",
        pickupDate: weekdayIn(6),
        reason: "cannot reach a drop-off",
        expectedState: { method: "SELF", state: "accepted" },
        expected: { agreementVersion: 0, oldChargedFeeCents: 0, newChargedFeeCents: 500, settlement: "deduct", amountCents: 0 },
      },
    },
    { readAmphora: async () => [pendingRecord(ORDER)], ...(after ? { after } : {}) }
  );
  expect(out.change.state).toBe("committed");
}
const wake = async () => (await q(`SELECT delivered_at FROM lifecycle_wakes WHERE method_change_id = $1`, [CHANGE]))[0];
const generationOf = async (sub: string) => Number((await q(`SELECT lifecycle_generation FROM return_submissions WHERE id = $1`, [sub]))[0].lifecycle_generation);

describe("the change's wake (R3-4)", () => {
  it("is delivered after the commit: the current generation's start Hook gets { kind: 'method-change', id }, then delivered_at", async () => {
    const fixture = await changeableSelf(q, ORDER);
    wf.resumeHook.mockResolvedValue(undefined);
    await commitChange(fixture);
    expect(wf.resumeHook).toHaveBeenCalledWith(lifecycleToken(fixture.submissionId, await generationOf(fixture.submissionId)), {
      kind: "method-change",
      id: CHANGE,
    });
    expect((await wake()).delivered_at).not.toBeNull();
  });

  it("no run waiting (HookNotFound) is a delivery too", async () => {
    const fixture = await changeableSelf(q, ORDER);
    wf.resumeHook.mockRejectedValue(new HookNotFoundError("x"));
    await commitChange(fixture);
    expect((await wake()).delivered_at).not.toBeNull();
  });

  it("a resume that throws records nothing; recovery delivers it — whatever the submission's stage — and only then marks it", async () => {
    const fixture = await changeableSelf(q, ORDER);
    wf.resumeHook.mockRejectedValue(new Error("workflow down"));
    await commitChange(fixture);
    expect((await wake()).delivered_at).toBeNull();

    // A stage the lifecycle scan never looks at: cancelled.
    await q(`UPDATE return_submissions SET state = 'cancelled', holder = NULL, holder_method_change = NULL, holder_since = NULL WHERE id = $1`, [fixture.submissionId]);
    const failed = await recoverLifecycles(mint, { deadline: Date.now() + 30_000 });
    expect(failed.changeWakes).toEqual([]);
    expect((await wake()).delivered_at).toBeNull();

    wf.resumeHook.mockReset().mockResolvedValue(undefined);
    const report = await recoverLifecycles(mint, { deadline: Date.now() + 30_000 });
    expect(report.changeWakes).toEqual([{ submission: fixture.submissionId, change: CHANGE }]);
    expect((await wake()).delivered_at).not.toBeNull();
    expect((await recoverLifecycles(mint, { deadline: Date.now() + 30_000 })).changeWakes).toEqual([]);
  });
});

describe("the SELF wait ends when the lane is no longer SELF", () => {
  it("selfWaitState reads the lane; the reminder's claim guard and the day-10 alert require SELF", async () => {
    const fixture = await changeableSelf(q, ORDER);
    const input = { submissionId: fixture.submissionId, orderId: ORDER, generation: await generationOf(fixture.submissionId) };
    expect((await selfWaitState(mint(ORDER), input, fixture.shipmentId)).selfLane).toBe(true);
    wf.resumeHook.mockResolvedValue(undefined);
    await commitChange(fixture);
    expect((await selfWaitState(mint(ORDER), input, fixture.shipmentId)).selfLane).toBe(false);
    // The reminder: withheld by its claim guard, never sent.
    await selfNudge(mint(ORDER), input, fixture.shipmentId, "reminder");
    expect(sent.messages).toEqual([]);
    expect(await q(`SELECT state FROM shipment_effects WHERE shipment_id = $1 AND command_key = 'reminder'`, [fixture.shipmentId])).toEqual([
      { state: "refused" },
    ]);
    expect(reminderClaimGuard.reason).toMatch(/no longer self-shipped/);
    await selfNudge(mint(ORDER), input, fixture.shipmentId, "alert");
    expect(await q(`SELECT dedupe_key FROM ops_alerts WHERE dedupe_key LIKE 'self-no-tracking:%'`)).toEqual([]);
  });

  it("a run parked in its tracking wait ends on the change's wake (Postgres says: no longer SELF)", async () => {
    const fixture = await changeableSelf(q, ORDER);
    const input = { submissionId: fixture.submissionId, orderId: ORDER, generation: await generationOf(fixture.submissionId) };
    const run = returnLifecycle(input);
    await vi.waitFor(() => expect(wf.awaiters.length).toBeGreaterThan(0), { timeout: 10_000 });
    let ended = false;
    void run.then(() => (ended = true));
    await new Promise((r) => setTimeout(r, 50));
    expect(ended).toBe(false); // still SELF, nothing verified: waiting

    wf.resumeHook.mockResolvedValue(undefined);
    await commitChange(fixture);
    wf.awaiters.shift()!({ kind: "method-change", id: CHANGE });
    await expect(run).resolves.toEqual({ done: true });
  });

  it("a wake that does not end the wait is consumed and the run awaits the NEXT one (one awaiter at a time)", async () => {
    const fixture = await changeableSelf(q, ORDER);
    const input = { submissionId: fixture.submissionId, orderId: ORDER, generation: await generationOf(fixture.submissionId) };
    const run = returnLifecycle(input);
    await vi.waitFor(() => expect(wf.awaiters.length).toBe(1), { timeout: 10_000 });
    wf.awaiters.shift()!({ kind: "tracking", attemptId: "00000000-0000-4000-8000-000000000000" }); // nothing verified in Postgres
    await vi.waitFor(() => expect(wf.awaiters.length).toBe(1), { timeout: 10_000 });
    wf.resumeHook.mockResolvedValue(undefined);
    await commitChange(fixture);
    wf.awaiters.shift()!({ kind: "method-change", id: CHANGE });
    await expect(run).resolves.toEqual({ done: true });
  });
});
