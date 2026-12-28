import "server-only";
// Change-method C6 + R3-8: the returns gateway's HTTP boundary — the one
// credential check and the one way an answer leaves (docs/api/returns-gateway.md).
//
// The gateway (shameless-gateway) sends `Authorization: Bearer $GATEWAY_SECRET`
// (it stores the value as RETURNS_WEB_SECRET). An unset secret DISABLES the
// API (503 `gateway-disabled`): a missing env var never opens it, and the
// caller can tell "not switched on here" from "wrong secret" (401). After the
// check, a writing route mints its order credential itself
// (`systemTarget(orderId, "gateway:<action id>")`, F1 rule 4) — never here.
//
// Every answer is JSON, never cached, and carries ids and money only — no
// customer email, name or address (R3-8 item 7; tests/gatewayPrivacy.test.ts).
//
// NOT "use server".
import { NextResponse } from "next/server";
import { bearerMatches } from "./bearer";

/** Every `error` code the gateway answers, closed (the doc lists exactly these). */
export const GATEWAY_ERRORS = [
  /** GATEWAY_SECRET is not set in this environment: the API is switched off. */
  "gateway-disabled",
  /** The Authorization header is not `Bearer $GATEWAY_SECRET`. */
  "unauthorized",
  /** The query or body does not have the documented shape. */
  "invalid",
  /** No submission has that id. */
  "submission-not-found",
  /** No method-change command has that id. */
  "command-not-found",
  /** No collection request has that id. */
  "collection-request-not-found",
  /** No confirm attempt has that id. */
  "confirmation-not-found",
  /** The command was decided and refused; `refusal` says why (closed enum). */
  "refused",
  /** The idempotency key was already used with a different request. */
  "idempotency-conflict",
  /** Amphora could not be read: nothing was decided or written; ask again with the same key. */
  "unavailable",
  /** The idempotency key was fenced (`POST …/fence`): that command did not happen and never will; nothing was decided or written. Use a new key. */
  "fenced",
  /** The key's stored records contradict each other (a claim with no decision): nothing was fenced; ops are alerted. */
  "key-inconsistent",
] as const;
export type GatewayError = (typeof GATEWAY_ERRORS)[number];

/** GATEWAY_SECRET as set, or null when unset or blank (blank counts as absent). */
export function gatewaySecret(): string | null {
  const value = process.env.GATEWAY_SECRET;
  return value?.trim() ? value : null;
}

/** The answer itself: JSON, never cached. */
export function gatewayJson(status: number, body: unknown): Response {
  return NextResponse.json(body, { status, headers: { "cache-control": "no-store" } });
}

export function gatewayError(status: number, error: GatewayError, extra: Record<string, unknown> = {}): Response {
  return gatewayJson(status, { error, ...extra });
}

/**
 * The credential check, first thing in every gateway route: null when the
 * request may proceed, otherwise the answer to send (503 disabled, 401 wrong).
 */
export function gatewayRefusal(req: Request): Response | null {
  const secret = gatewaySecret();
  if (!secret) return gatewayError(503, "gateway-disabled");
  if (!bearerMatches(req, secret)) return gatewayError(401, "unauthorized");
  return null;
}
