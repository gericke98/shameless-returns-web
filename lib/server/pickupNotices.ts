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
//
// Time (plan 2026-12-23-f4-pickup-integration.md §5.2, D1): every outside call
// takes its timeout from the route's ONE budget (lib/budget.ts) —
// `min(remaining, 10 s)` — so the Postmark call is at most 10 s too.
// Dispatch admits a claim only while two full per-call allocations remain
// (the recipient read and the Postmark call), and rechecks after the claim,
// after Shopify and immediately before the authorization, whose wait for the
// order lock is itself bounded by the budget. Running out of time is never
// evidence: it stops the run and leaves an undispatched claim to its lease
// (recovered by a later claim), never superseding a valid version. Once
// authorized, an outcome — definitive or uncertain — is always recorded under
// the fence. The email limit per run holds independently of time.
import { randomUUID } from "node:crypto";
import axios from "axios";
import { buildPickupNoticeEmail, type PickupNoticeContent } from "@/lib/emails";
import { BudgetExhausted, CALL_TIMEOUT_MS, deadlineCut, type Budget, type CallTimeout } from "@/lib/budget";
import { evidenceHash } from "@/lib/pickup/glsObservation";
import { shopifyGraphQL, graphQLErrors } from "@/lib/settlement/shopify";
import { postmarkEnv } from "./serviceEnv";
import type { WriteCapability } from "./identity";
import {
  claimProposal,
  dispatchProposal,
  insertProposal,
  LOCK_NOT_AVAILABLE,
  openNoRecipientReview,
  proposalCandidates,
  recordOutcome,
  supersedeClaimed,
  type Candidate,
  type SendOutcome,
} from "./pickupStore";

/**
 * `lasting`: the order itself has no email (or is not a Shopify order): a
 * person must act, so it becomes a review. Otherwise Shopify did not answer:
 * tried again on the next run. `exhausted`: it did not answer because the
 * caller's budget ran out (before the call, or the deadline cut it) — the
 * budget's, not Shopify's.
 */
export type Recipient = { email: string; locale: "es" | "en" } | { error: string; lasting: boolean; exhausted?: true };

const ORDER_RECIPIENT = `query PickupRecipient($id: ID!) { order(id: $id) { email customerLocale } }`;

/** Below this much time left, an outside call is not started. */
export const MIN_CALL_MS = 1_000;
/** The least wait for the order lock an authorization is started with. */
export const MIN_LOCK_MS = 1_000;
/** Two full per-call allocations: the dispatch's recipient read and its Postmark call. */
export const DISPATCH_ADMISSION_MS = 2 * CALL_TIMEOUT_MS;

/** The order's contact email and language, from Shopify, by the order's own id, within `budget`. */
export async function readRecipient(shopifyOrderId: string, budget: Budget): Promise<Recipient> {
  if (!/^\d+$/.test(shopifyOrderId)) return { error: "not a Shopify order id", lasting: true };
  if (budget.remaining() < MIN_CALL_MS) return { error: "the budget ran out before the Shopify read", lasting: false, exhausted: true };
  const timeout = budget.timeoutFor("a Shopify recipient read");
  const answer = await shopifyGraphQL(ORDER_RECIPIENT, { id: `gid://shopify/Order/${shopifyOrderId}` }, timeout.ms);
  if (answer.kind !== "answer") {
    // The one classifier (lib/budget.ts), on THIS call's allocation and the
    // transport's typed cause: a request the transport reports as cut by its
    // own signal, when that signal's time was the caller's deadline, is the
    // budget's. A status Shopify answered with (even past the deadline), a
    // network failure, or a time-out at the 10 s per-call cap: Shopify's.
    const cut = answer.cause === "transport" ? deadlineCut(timeout, answer.thrown, "a Shopify recipient read") : null;
    if (cut) return { error: `shopify: ${answer.error} (the budget's deadline)`, lasting: false, exhausted: true };
    return { error: `shopify: ${answer.error}`, lasting: false };
  }
  const errors = graphQLErrors(answer.body);
  if (errors) return { error: `shopify: ${errors}`, lasting: false };
  const order = answer.body?.data?.order;
  if (!order) return { error: "Shopify has no such order", lasting: true };
  const email = typeof order.email === "string" ? order.email.trim() : "";
  if (!email) return { error: "the order has no email", lasting: true };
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

export type ProposeReport = {
  proposed: number;
  skipped: { orderId: string; why: string }[];
  /** The budget ran out before every candidate was read; `unattempted` lists the rest (proposed on a later run). */
  exhausted: boolean;
  unattempted: string[];
};

/** Build today's versions within `budget`: `approved` under the standing approval, otherwise `proposed` until approved by id. */
export async function proposeDue(cap: WriteCapability, today: string, budget: Budget): Promise<ProposeReport> {
  const report: ProposeReport = { proposed: 0, skipped: [], exhausted: false, unattempted: [] };
  const candidates = await proposalCandidates(today);
  for (const [i, c] of candidates.entries()) {
    const r = await readRecipient(c.shopifyOrderId, budget);
    if ("error" in r && r.exhausted) {
      report.exhausted = true;
      report.unattempted = candidates.slice(i).map((x) => x.orderId);
      break;
    }
    if ("error" in r) {
      if (r.lasting) await openNoRecipientReview(cap, c.orderId, r.error);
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
    }, today);
    if (id) report.proposed += 1;
  }
  return report;
}

const POSTMARK_URL = "https://api.postmarkapp.com/email";

/**
 * One Postmark call, classified, with the timeout the caller's budget gives it
 * at the call (D1: at most 10 s). Postmark has no idempotency key: anything
 * short of an answer is uncertain.
 *
 * The transport protections are the Amphora reader's (lib/server/
 * amphoraListing.ts, its `amphoraCall` options), for the same two reasons:
 *   · `timeout` alone is not a wall-clock bound — the redirect transport
 *     (follow-redirects) clears its timer once response headers arrive, so a
 *     body streamed slowly could outlive D1 and the route. `signal:
 *     AbortSignal.timeout(ms)` (axios's cancellation primitive) aborts the
 *     whole exchange, body included, at the allocation;
 *   · `maxRedirects: 0`: a 307/308 would replay the POST under the same
 *     dispatch authorization, a second submission the ledger cannot tell
 *     apart. A redirect is returned, never followed.
 * An abort and a 3xx are both uncertain: never resent.
 * `endpoint` is Postmark's; a test points it at a local server.
 */
export async function sendViaPostmark(
  payload: Record<string, unknown>,
  token: string,
  timeout: CallTimeout,
  endpoint: string = POSTMARK_URL
): Promise<SendOutcome> {
  try {
    const res = await axios.post(endpoint, payload, {
      headers: { Accept: "application/json", "Content-Type": "application/json", "X-Postmark-Server-Token": token },
      timeout: timeout.ms,
      signal: AbortSignal.timeout(timeout.ms),
      maxRedirects: 0,
      validateStatus: () => true,
    });
    if (res.status >= 300 && res.status < 400) {
      return { kind: "uncertain", error: `HTTP ${res.status}: a redirect, not followed` };
    }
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
    const why = String(error?.code ?? error?.message ?? "no answer").slice(0, 200);
    return { kind: "uncertain", error: timeout.setBy === "deadline" ? `${why} (the budget's deadline, ${timeout.ms} ms)` : why };
  }
}

export type DispatchReport = {
  sent: number;
  superseded: number;
  refused: number;
  uncertain: number;
  /** Authorized and sent, but the fence refused the outcome (the claim was taken over): not counted as sent. */
  unrecorded: number;
  /** Claims found no longer ours and alive at authorization (expired, taken over, or already superseded): left as they are. */
  fenceLost: number;
  /** Claims left undispatched because the budget ran out: recovered once their lease expires. */
  leftClaimed: number;
  /** Why the run stopped early: the budget, or the email limit; null when nothing more was due. */
  stopped: null | "budget-exhausted" | "limit";
};

const lockTimedOut = (error: unknown) => (error as { code?: unknown } | null)?.code === LOCK_NOT_AVAILABLE;

/** Send what is approved and due, at most `max`, each through the fenced ledger, within `budget`. */
export async function dispatchDue(cap: WriteCapability, today: string, max: number, budget: Budget): Promise<DispatchReport> {
  const report: DispatchReport = { sent: 0, superseded: 0, refused: 0, uncertain: 0, unrecorded: 0, fenceLost: 0, leftClaimed: 0, stopped: null };
  // Checked before any claim: a missing token must not turn into "uncertain" sends.
  const token = postmarkEnv().serverToken;
  const me = randomUUID();
  const outOfTime = (claimed: boolean) => {
    report.stopped = "budget-exhausted";
    if (claimed) report.leftClaimed += 1;
  };
  for (let i = 0; ; i += 1) {
    if (i >= max) {
      report.stopped = "limit";
      break;
    }
    // Before the claim: both calls must still fit.
    if (budget.remaining() < DISPATCH_ADMISSION_MS) {
      outOfTime(false);
      break;
    }
    const c = await claimProposal(cap, me, today);
    if (!c) break;
    // After the claim (the claim took time too).
    if (budget.remaining() < DISPATCH_ADMISSION_MS) {
      outOfTime(true);
      break;
    }
    const now = await readRecipient(c.shopifyOrderId, budget);
    if ("error" in now && now.exhausted) {
      outOfTime(true);
      break;
    }
    // Shopify did not answer: leave the claim to expire; it is claimed again
    // on a later run (its attempt is then marked expired). Nothing is sent.
    if ("error" in now && !now.lasting) continue;
    // After Shopify: a full Postmark allocation and a lock wait must remain.
    if (budget.remaining() < CALL_TIMEOUT_MS + MIN_LOCK_MS) {
      outOfTime(true);
      break;
    }
    const current = "error" in now ? { recipient: "", locale: c.locale } : { recipient: now.email, locale: now.locale };
    // The payload is prepared before anything durable says "dispatched".
    const email = buildPickupNoticeEmail(c.content as PickupNoticeContent, c.locale);
    const payload = { ...email, To: c.recipient, MessageStream: "outbound", Tag: `pickup-${c.purpose}`, Metadata: { attempt: c.attemptId, order: c.orderId } };
    // Immediately before the authorization: its lock wait may use only what
    // leaves the Postmark call its full allocation.
    const lockMs = budget.remaining() - CALL_TIMEOUT_MS;
    if (lockMs < MIN_LOCK_MS) {
      outOfTime(true);
      break;
    }
    let authorized;
    try {
      authorized = await dispatchProposal(cap, c, me, today, current, lockMs);
    } catch (error) {
      if (lockTimedOut(error)) {
        outOfTime(true);
        break;
      }
      throw error;
    }
    if (authorized === "fence-lost") {
      report.fenceLost += 1;
      continue;
    }
    if (authorized === "invalid") {
      await supersedeClaimed(cap, c, me);
      report.superseded += 1;
      continue;
    }
    // Authorized: the timeout is recomputed at the Postmark boundary. Nothing
    // left: it is not sent, and is recorded uncertain (a dispatched version is
    // never resent; a person decides).
    let timeout: CallTimeout | null = null;
    try {
      timeout = budget.timeoutFor("the Postmark send");
    } catch (error) {
      if (!(error instanceof BudgetExhausted)) throw error;
    }
    const outcome: SendOutcome = timeout
      ? await sendViaPostmark(payload, token, timeout)
      : { kind: "uncertain", error: "the budget ran out at the Postmark boundary after authorization: not sent" };
    if (!(await recordOutcome(cap, c, me, outcome))) {
      report.unrecorded += 1;
      continue;
    }
    if (outcome.kind === "accepted") report.sent += 1;
    else if (outcome.kind === "rejected") report.refused += 1;
    else report.uncertain += 1;
  }
  return report;
}
