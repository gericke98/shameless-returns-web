import "server-only";
// Proposing and sending pickup-point emails (plan 2026-12-20-pickup-point-
// mac-reader.md §5–8). The ledger is lib/server/pickupStore.ts; this module
// adds the two outside reads and the one outside effect:
//   · the recipient, read from Shopify by the order's id when a version is
//     built AND again right before dispatch (a changed email is never used);
//   · the Postmark send, whose result is classified exactly:
//     accepted (ErrorCode 0 + MessageID), rejected (Postmark answered with a
//     non-zero ErrorCode: nothing was sent), or uncertain (no answer, a 5xx,
//     a timeout: it may have been sent; never resent).
import { randomUUID } from "node:crypto";
import axios from "axios";
import { buildPickupNoticeEmail, type PickupNoticeContent } from "@/lib/emails";
import { evidenceHash } from "@/lib/pickup/glsObservation";
import { shopifyGraphQL, graphQLErrors } from "@/lib/settlement/shopify";
import { postmarkEnv } from "./serviceEnv";
import type { WriteCapability } from "./identity";
import {
  claimProposal,
  dispatchProposal,
  insertProposal,
  proposalCandidates,
  recordOutcome,
  supersedeClaimed,
  type Candidate,
  type PickupPolicy,
  type SendOutcome,
} from "./pickupStore";

export type Recipient = { email: string; locale: "es" | "en" } | { error: string };

const ORDER_RECIPIENT = `query PickupRecipient($id: ID!) { order(id: $id) { email customerLocale } }`;

/** The order's contact email and language, from Shopify, by the order's own id. */
export async function readRecipient(shopifyOrderId: string): Promise<Recipient> {
  if (!/^\d+$/.test(shopifyOrderId)) return { error: "not a Shopify order id" };
  const answer = await shopifyGraphQL(ORDER_RECIPIENT, { id: `gid://shopify/Order/${shopifyOrderId}` });
  if (answer.kind !== "answer") return { error: `shopify: ${answer.error}` };
  const errors = graphQLErrors(answer.body);
  if (errors) return { error: `shopify: ${errors}` };
  const order = answer.body?.data?.order;
  const email = typeof order?.email === "string" ? order.email.trim() : "";
  if (!order || !email) return { error: "the order has no email" };
  const locale = typeof order.customerLocale === "string" && order.customerLocale.toLowerCase().startsWith("es") ? "es" : "en";
  return { email, locale };
}

export function noticeContent(c: Candidate): PickupNoticeContent {
  return {
    purpose: c.purpose,
    orderName: c.orderName,
    point: {
      name: c.reading.point.name,
      street: c.reading.point.street ?? null,
      postalCode: c.reading.point.postalCode ?? null,
      locality: c.reading.point.locality ?? null,
      schedules: Array.isArray(c.reading.point.schedules) ? c.reading.point.schedules : [],
    },
    deadline: c.reading.deadline,
    trackingUrl: c.carrierUrl,
  };
}

export type ProposeReport = { proposed: number; skipped: { orderId: string; why: string }[] };

/** Build today's versions. Approved at creation only under a persisted auto-approve policy. */
export async function proposeDue(cap: WriteCapability, today: string, policy: NonNullable<PickupPolicy>): Promise<ProposeReport> {
  const report: ProposeReport = { proposed: 0, skipped: [] };
  for (const c of await proposalCandidates(today)) {
    const r = await readRecipient(c.shopifyOrderId);
    if ("error" in r) {
      report.skipped.push({ orderId: c.orderId, why: r.error });
      continue;
    }
    const content = noticeContent(c);
    const id = await insertProposal(cap, {
      candidate: c,
      recipient: r.email,
      locale: r.locale,
      content,
      contentHash: evidenceHash({ content, recipient: r.email, locale: r.locale }),
      approvedBy: policy.autoApprove ? `policy:${policy.setBy}` : null,
    });
    if (id) report.proposed += 1;
  }
  return report;
}

const POSTMARK_URL = "https://api.postmarkapp.com/email";

/** One Postmark call, classified. Postmark has no idempotency key: anything short of an answer is uncertain. */
export async function sendViaPostmark(payload: Record<string, unknown>, token: string): Promise<SendOutcome> {
  try {
    const res = await axios.post(POSTMARK_URL, payload, {
      headers: { Accept: "application/json", "Content-Type": "application/json", "X-Postmark-Server-Token": token },
      timeout: 20_000,
      validateStatus: () => true,
    });
    const body = res.data ?? {};
    const code = typeof body.ErrorCode === "number" ? body.ErrorCode : null;
    if (res.status === 200 && code === 0 && typeof body.MessageID === "string" && body.MessageID) {
      return { kind: "accepted", messageId: body.MessageID };
    }
    if (res.status >= 400 && res.status < 500 && code !== null && code !== 0) {
      return { kind: "rejected", errorCode: code, error: String(body.Message ?? `HTTP ${res.status}`) };
    }
    return { kind: "uncertain", error: `HTTP ${res.status}${code !== null ? ` ErrorCode ${code}` : ""}` };
  } catch (error: any) {
    return { kind: "uncertain", error: String(error?.code ?? error?.message ?? "no answer").slice(0, 200) };
  }
}

export type DispatchReport = { sent: number; superseded: number; refused: number; uncertain: number };

/** Send what is approved and due, at most `max`, each through the fenced ledger. */
export async function dispatchDue(cap: WriteCapability, today: string, max: number): Promise<DispatchReport> {
  const report: DispatchReport = { sent: 0, superseded: 0, refused: 0, uncertain: 0 };
  // Checked before any claim: a missing token must not turn into "uncertain" sends.
  const token = postmarkEnv().serverToken;
  const me = randomUUID();
  for (let i = 0; i < max; i += 1) {
    const c = await claimProposal(cap, me, today);
    if (!c) break;
    const now = await readRecipient(c.shopifyOrderId);
    const current = "error" in now ? "" : now.email;
    if (!(await dispatchProposal(cap, c, me, today, current))) {
      await supersedeClaimed(cap, c, me);
      report.superseded += 1;
      continue;
    }
    const email = buildPickupNoticeEmail(c.content as PickupNoticeContent, c.locale);
    const outcome = await sendViaPostmark(
      { ...email, To: c.recipient, MessageStream: "outbound", Tag: `pickup-${c.purpose}`, Metadata: { attempt: c.attemptId, order: c.orderId } },
      token
    );
    await recordOutcome(cap, c, me, outcome);
    if (outcome.kind === "accepted") report.sent += 1;
    else if (outcome.kind === "rejected") report.refused += 1;
    else report.uncertain += 1;
  }
  return report;
}
