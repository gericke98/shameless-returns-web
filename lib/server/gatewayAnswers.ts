import "server-only";
// Change-method C6 + R3-8: what each gateway route accepts (zod), and the
// one `invalid` answer — so each route stays a credential check, a parse,
// one domain call and its answer (docs/api/returns-gateway.md).
//
// Status codes: 200 a read (or a fence's answer); 202 a command accepted (its
// effects run after); 400 `invalid`; 404 `submission-not-found` |
// `command-not-found` | `collection-request-not-found` |
// `confirmation-not-found`; 409 `refused` (a closed `refusal`) | `fenced`;
// 422 `idempotency-conflict`; 500 `key-inconsistent`; 503 `unavailable`
// (Amphora unread, nothing decided). ids and money only: no
// customer data and no provider text leaves through here.
//
// NOT "use server".
import { z } from "zod";
import { CHANGE_SETTLEMENTS } from "@/lib/methodChange/terms";
import { gatewayError } from "./gateway";

/** GET …/change-method/preview */
export const PreviewQuery = z.strictObject({
  method: z.literal("AMPHORA"),
  /** Europe/Madrid calendar date. */
  pickupDate: z.iso.date(),
});

const cents = z.int().nonnegative();
const text = z.string().refine((s) => s.trim() !== "", "must not be blank");

/** POST …/change-method */
export const ChangeMethodBody = z.strictObject({
  method: z.literal("AMPHORA"),
  pickupDate: z.iso.date(),
  reason: text,
  /** The command's id: a replay with it answers the stored command. */
  idempotencyKey: z.uuid(),
  expectedState: z.strictObject({ method: z.string(), state: z.string() }),
  /** What the preview showed (R3-8 item 2); any difference is refused `price-changed`. */
  expected: z.strictObject({
    agreementVersion: cents,
    oldChargedFeeCents: cents,
    newChargedFeeCents: cents,
    settlement: z.enum(CHANGE_SETTLEMENTS),
    amountCents: cents,
  }),
});

/** POST /api/returns/collection-requests/{id}/confirm (cm-plan N1 R2-5) */
export const ConfirmBody = z.strictObject({
  /** The collection date Amphora confirmed, Europe/Madrid calendar date. */
  date: z.iso.date(),
  amphoraTicketId: text,
  /** Amphora's message on that ticket: its `date` stamp exactly as tickets/get returns it (selects within what is read). */
  messageStamp: text,
  by: text,
  idempotencyKey: z.uuid(),
});

/** POST …/fence (cm-plan G2-2): who fences, the same rule as the confirm `by`. */
export const FenceBody = z.strictObject({
  by: text,
});

/** A key named in a fence route's path: a strict uuid (cm-plan G2-2). */
export const KeyId = z.uuid();

/** 400 `invalid`, naming the fields (never echoing their values). */
export function invalidAnswer(detail: string | z.ZodError): Response {
  const said = typeof detail === "string" ? detail : detail.issues.map((i) => `${i.path.join(".") || "(body)"}: ${i.message}`).join("; ");
  return gatewayError(400, "invalid", { detail: said });
}

/** The body as JSON, or null when it is not JSON. */
export async function jsonBody(req: Request): Promise<{ ok: true; value: unknown } | { ok: false }> {
  try {
    return { ok: true, value: await req.json() };
  } catch {
    return { ok: false };
  }
}

/** The search parameters as a plain object; null when a name is repeated (which one was meant is not ours to pick). */
export function queryOf(req: Request): Record<string, string> | null {
  const params = new URL(req.url).searchParams;
  const names = Array.from(params.keys());
  if (new Set(names).size !== names.length) return null;
  return Object.fromEntries(params);
}
