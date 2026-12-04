import { readFileSync } from "node:fs";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { changeableSelf, pendingRecord, weekdayIn } from "./support/methodChangeFixture";

// Change-method B2 section 5: the three customer emails of a method change
// (lib/emails.ts, ES + EN, PENDING SANTI) and the notify effects that send
// them (lib/lifecycle/providers/notify.ts): each waits for what it states,
// reads its change through the effect's own method_change_id, and the
// "booked" email can only state a CONFIRMED date.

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
const sent = vi.hoisted(() => ({ messages: [] as any[] }));
vi.mock("@/lib/server/postmark", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/postmark")>()),
  sendPostmark: async (m: any) => {
    sent.messages.push(m);
    return { kind: "accepted", messageId: `pm-${sent.messages.length}` };
  },
}));
vi.mock("@/lib/server/amphora", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/amphora")>()),
  approveAmphoraReturn: async () => ({ ...pendingRecord("500"), internal_status: "APROVED" }),
  getAmphoraReturnsByIds: async () => [pendingRecord("500")],
}));
vi.mock("@/lib/lifecycle/run", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/lifecycle/run")>()),
  startEffectDispatch: async (_job: unknown, effectId: string) => ({ runId: `run-${effectId}` }),
}));

import {
  buildCollectionArrangingEmail,
  buildCollectionBookedEmail,
  buildMethodChangePayLinkEmail,
  longDate,
} from "@/lib/emails";
import { dispatchEffect } from "@/lib/lifecycle/dispatch";
import { systemTarget } from "@/lib/server/identity";
import { vid } from "./support/verified";

const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;
const ORDER = "500";
const CHANGE = "dddddddd-0000-4000-8000-000000000001";
const job = systemTarget(ORDER, "test");

beforeAll(() => env.ready);
beforeEach(async () => {
  await env.reset();
  sent.messages.length = 0;
});

describe("the templates (ES and EN, copy PENDING SANTI)", () => {
  it("every builder is marked pending Santi's copy approval in the source", () => {
    const source = readFileSync("lib/emails.ts", "utf8");
    for (const name of ["buildMethodChangePayLinkEmail", "buildCollectionArrangingEmail", "buildCollectionBookedEmail"]) {
      const doc = source.slice(Math.max(0, source.indexOf(`export function ${name}`) - 200), source.indexOf(`export function ${name}`));
      expect(doc).toContain("PENDING SANTI: copy not approved");
    }
    expect(source).toContain("// PENDING SANTI: copy not approved");
  });

  it("a stored calendar date is written out in the customer's language, never shifted by a time zone", () => {
    expect(longDate("es", "2026-12-10")).toBe("jueves, 10 de diciembre");
    expect(longDate("en", "2026-12-10")).toBe("Thursday 10 December");
  });

  it.each(["es", "en"] as const)("pay link (%s): the amount in euros, the date, the link — escaped", (locale) => {
    const e = buildMethodChangePayLinkEmail("Ana <b>", locale, 500, "https://pay.example/c?x=1&y=2", "2026-12-10");
    expect(e.HtmlBody).toContain(locale === "es" ? "5,00" : "5.00");
    expect(e.HtmlBody).toContain(longDate(locale, "2026-12-10"));
    expect(e.HtmlBody).toContain("https://pay.example/c?x=1&#38;y=2");
    expect(e.HtmlBody).toContain("Ana &#60;b&#62;");
    expect(e.TextBody).toContain("https://pay.example/c?x=1&y=2");
    expect(e.HtmlBody).toContain("cid:embedded-image");
  });

  it.each(["es", "en"] as const)("arranging (%s) states the REQUESTED date as asked, booked the CONFIRMED one", (locale) => {
    const arranging = buildCollectionArrangingEmail("Ana", locale, "2026-12-10");
    const booked = buildCollectionBookedEmail("Ana", locale, "2026-12-11");
    expect(arranging.HtmlBody).toContain(longDate(locale, "2026-12-10"));
    expect(booked.HtmlBody).toContain(longDate(locale, "2026-12-11"));
    expect(arranging.Subject).not.toBe(booked.Subject);
  });

  it.each(["es", "en"] as const)("booked (%s, cm-plan N1 R2-7): renders without a tracking number, adds it (and its link) when present, names the exchange", (locale) => {
    const bare = buildCollectionBookedEmail("Ana", locale, "2026-12-11");
    expect(bare.HtmlBody).not.toContain("1Z999");
    expect(bare.TextBody).toContain(longDate(locale, "2026-12-11").replace(/<[^>]+>/g, ""));
    const tracked = buildCollectionBookedEmail("Ana", locale, "2026-12-11", { number: "1Z999", url: "https://ups.example/1Z999" });
    expect(tracked.HtmlBody).toContain('<a href="https://ups.example/1Z999">1Z999</a>');
    expect(tracked.TextBody).toContain("1Z999");
    const plainNumber = buildCollectionBookedEmail("Ana", locale, "2026-12-11", { number: "1Z999", url: null });
    expect(plainNumber.HtmlBody).toContain("<strong>1Z999</strong>");
    const exchange = buildCollectionBookedEmail("Ana", locale, "2026-12-11", null, { replacements: ["Jeans — M"] } as any);
    expect(exchange.HtmlBody).toContain("Jeans — M");
  });
});

async function committedChange(opts: { paid?: boolean } = {}) {
  const fixture = await changeableSelf(q, ORDER, opts);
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
        expected: opts.paid
          ? { agreementVersion: 0, oldChargedFeeCents: 0, newChargedFeeCents: 500, settlement: "pay-link", amountCents: 500 }
          : { agreementVersion: 0, oldChargedFeeCents: 0, newChargedFeeCents: 500, settlement: "deduct", amountCents: 0 },
      },
    },
    { readAmphora: async () => [pendingRecord(ORDER)], after: async () => {} }
  );
  return { ...fixture, change: out.change };
}

const effectId = async (key: string) => String((await q(`SELECT id FROM shipment_effects WHERE method_change_id = $1 AND command_key = $2`, [CHANGE, key]))[0].id);
const run = async (key: string) => dispatchEffect(job, { effectId: await effectId(key), orderId: ORDER });

describe("the notify effects of a change", () => {
  it("arranging waits for the approve, then sends the requested date", async () => {
    await committedChange();
    expect(((await run(`collection-arranging:${CHANGE}`)) as any).status).toBe("waiting");
    expect(sent.messages).toHaveLength(0);
    await run(`collection:${CHANGE}`);
    expect(((await run(`collection-arranging:${CHANGE}`)) as any).status).toBe("confirmed");
    const [{ requested_date }] = await q(`SELECT to_char(requested_date, 'YYYY-MM-DD') AS requested_date FROM method_changes WHERE id = $1`, [CHANGE]);
    expect(sent.messages).toHaveLength(1);
    expect(sent.messages[0].htmlBody).toContain(longDate("es", requested_date));
    expect(sent.messages[0].tag).toBe("collection-arranging");
  });

  it("the pay-link email waits for its URL, then sends it", async () => {
    await committedChange({ paid: true });
    expect(((await run(`pay-link:${CHANGE}`)) as any).status).toBe("waiting");
    await q(`UPDATE method_changes SET stripe_session_id = 'cs_1', pay_url = 'https://checkout.example/cs_1', session_expires_at = now() + interval '1 day' WHERE id = $1`, [CHANGE]);
    expect(((await run(`pay-link:${CHANGE}`)) as any).status).toBe("confirmed");
    expect(sent.messages[0].htmlBody).toContain("https://checkout.example/cs_1");
  });

  it("the old change-owned booked key is no template any more (cm-plan N1: the parcel's milestone:collection is): refused, never sent", async () => {
    const { shipmentId } = await committedChange();
    await q(`INSERT INTO shipment_effects (shipment_id, kind, command_key, method_change_id) VALUES ($1, 'notify', $2, $3)`, [shipmentId, `collection-booked:${CHANGE}`, CHANGE]);
    await expect(run(`collection-booked:${CHANGE}`)).rejects.toThrow(/no notify template/);
    expect(sent.messages).toHaveLength(0);
  });

  it("a change key on an effect no change owns is refused (ownership is the column, not the key)", async () => {
    const { shipmentId } = await committedChange();
    const other = CHANGE.replace(/1$/, "9");
    await q(`INSERT INTO shipment_effects (shipment_id, kind, command_key) VALUES ($1, 'notify', $2)`, [shipmentId, `collection-arranging:${other}`]);
    const [row] = await q(`SELECT id FROM shipment_effects WHERE shipment_id = $1 AND method_change_id IS NULL AND command_key = $2`, [shipmentId, `collection-arranging:${other}`]);
    expect(((await dispatchEffect(job, { effectId: String(row.id), orderId: ORDER })) as any)).toMatchObject({ status: "rejected", state: "refused" });
    expect(sent.messages).toHaveLength(0);
  });
});
