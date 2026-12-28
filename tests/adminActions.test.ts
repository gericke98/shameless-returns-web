import { beforeEach, describe, expect, it, vi } from "vitest";

// `settleRow` (was `validateReturn`) is a "use server" action: an independently addressable
// HTTP endpoint that `middleware.ts` does not cover. It settles money, so it
// must be unreachable without an admin session (kept IN ADDITION to the
// ledger's ownership, S2 plan L7), and nothing the caller sends may decide
// what is paid. D3 (rule 4): the button names the submission the dashboard
// showed the row in, and the row; the row must be a line of that submission,
// and settlement executes that submission — never one looked up from the row.

const session = { value: null as unknown };
vi.mock("next-auth", () => ({ getServerSession: async () => session.value }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("next/cache", () => ({ revalidatePath: () => {}, revalidateTag: () => {} }));
vi.mock("@/lib/server/orderScope", () => ({ orderScope: () => ({}) }));

const SUB = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
/** submission_lines as the handler reads them: (submission, row). */
const LINES = new Set([`${SUB}:7`]);
const reads: Array<{ submissionId: unknown; rowId: unknown }> = [];
vi.mock("@/db/drizzle", async () => (await import("./support/drizzleMock")).drizzleModule({
  default: {},
  readQuery: async (statement: any) => {
    const values = (statement?.queryChunks ?? []).filter((c: any) => typeof c !== "object");
    const [submissionId, rowId] = values;
    reads.push({ submissionId, rowId });
    return { rows: LINES.has(`${submissionId}:${rowId}`) ? [{ id: submissionId }] : [] };
  },
}));
vi.mock("@/lib/server/opsAlertOutbox", () => ({ enqueueOpsAlert: async () => true }));

const calls = { settle: [] as Array<[unknown, string, number[]]> };
vi.mock("@/lib/settlement/settle", () => ({
  settleSubmission: async (cap: unknown, submissionId: string, ids: number[]) => {
    calls.settle.push([cap, submissionId, ids]);
    return { submissionId, lines: ids.map((id) => ({ productsorderId: id, status: "paid" })) };
  },
}));

async function click(input: any = { submissionId: SUB, rowId: 7 }) {
  const { settleRow } = await import("@/actions/refund");
  return settleRow(input);
}

beforeEach(() => {
  calls.settle.length = 0;
  reads.length = 0;
  session.value = null;
  vi.resetModules();
});

describe("settleRow authorization", () => {
  it("settles nothing for an unauthenticated caller", async () => {
    expect(await click()).toEqual({ ok: false, reason: "not-admin" });
    expect(reads).toHaveLength(0);
    expect(calls.settle).toHaveLength(0);
  });

  it("settles nothing for a signed-in non-admin", async () => {
    session.value = { user: { role: "user" } };
    expect(await click()).toEqual({ ok: false, reason: "not-admin" });
    expect(calls.settle).toHaveLength(0);
  });

  it("proceeds for an admin session, settling the NAMED submission", async () => {
    session.value = { user: { role: "admin" } };
    await click();
    // Settled under the admin session's capability (F1 spec §11).
    expect(calls.settle).toEqual([[{ admin: "admin" }, SUB, [7]]]);
    expect(reads).toEqual([{ submissionId: SUB, rowId: 7 }]);
  });
});

describe("settleRow does not trust the caller", () => {
  it("pays nothing for a row that is not a line of the named submission", async () => {
    session.value = { user: { role: "admin" } };
    expect(await click({ submissionId: OTHER, rowId: 7 })).toEqual({ ok: false, reason: "not-settleable" });
    expect(await click({ submissionId: SUB, rowId: 8 })).toEqual({ ok: false, reason: "not-settleable" });
    expect(calls.settle).toHaveLength(0);
  });

  it("pays nothing for a malformed submission or row id", async () => {
    session.value = { user: { role: "admin" } };
    expect(await click({ submissionId: SUB, rowId: "7; DROP TABLE" })).toEqual({ ok: false, reason: "invalid-input" });
    expect(await click({ submissionId: SUB, rowId: -1 })).toEqual({ ok: false, reason: "invalid-input" });
    expect(await click({ rowId: 7 })).toEqual({ ok: false, reason: "invalid-input" });
    expect(await click({ submissionId: "not-a-uuid", rowId: 7 })).toEqual({ ok: false, reason: "invalid-input" });
    expect(reads).toHaveLength(0);
    expect(calls.settle).toHaveLength(0);
  });

  it("refuses any other field the caller adds (no price, credit flag or return id crosses)", async () => {
    session.value = { user: { role: "admin" } };
    expect(await click({ submissionId: SUB, rowId: 7, price: "9999.00" })).toEqual({ ok: false, reason: "invalid-input" });
    expect(await click({ submissionId: SUB, rowId: 7, return_id: "r-evil" })).toEqual({ ok: false, reason: "invalid-input" });
    expect(calls.settle).toHaveLength(0);
  });
});
