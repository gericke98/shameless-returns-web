import "server-only";
// What every provider effect shares (F4-1 T4): the shape a provider module
// hands the engine, and how a failed request is classified.
//
// A provider module exports a function that returns everything of an
// `EffectSpec` except `ref` and `scope`, which the lifecycle step supplies.
// Its parts are separately callable, so each can be tested on its own:
// `prepare` (reads, builds the frozen request), `dispatch` (one call, then a
// classification — never a throw for a provider answer), `reconcile` (only
// where the provider has a correlation key), `adopt` (a read by the provider's
// id) and `onConfirmed` (statements carrying the claim's `guard`).
import axios from "axios";
import type { EffectSpec } from "@/lib/lifecycle/effects";

export type ProviderEffect<Req> = Omit<EffectSpec<Req>, "ref" | "scope">;

/** How long one provider call may take before its answer is "ambiguous". */
export const PROVIDER_TIMEOUT_MS = 30_000;

/**
 * Node's error codes for a request that never reached the provider: the
 * connection was refused, or the host name did not resolve. Nothing was sent,
 * so the engine releases the claim and the step retries.
 */
const NEVER_SENT = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"]);

/**
 * A request that failed without a provider answer: provably not sent (the
 * codes above), or ambiguous (a timeout, a reset, anything else — the request
 * may have arrived).
 */
export function classifyTransportError(error: unknown): { kind: "not-sent" | "ambiguous"; reason: string } {
  const e = error as any;
  const code: string | undefined = e?.code ?? e?.cause?.code;
  const message = e?.message ?? String(error);
  if (code && NEVER_SENT.has(code)) return { kind: "not-sent", reason: `${code}: ${message}` };
  return { kind: "ambiguous", reason: code ? `${code}: ${message}` : message };
}

/** The HTTP answer inside an axios error, if the provider answered at all. */
export function httpAnswerOf(error: unknown): { status: number; data: unknown } | null {
  if (axios.isAxiosError(error) && error.response) {
    return { status: error.response.status, data: error.response.data };
  }
  return null;
}

/** A provider body for a reason line: short, never `[object Object]`. */
export function describeBody(data: unknown): string {
  if (data === undefined || data === null) return "";
  const text = typeof data === "string" ? data : JSON.stringify(data);
  return text.length > 500 ? `${text.slice(0, 500)}…` : text;
}

export const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];
