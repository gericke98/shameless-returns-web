import "server-only";
// The Amphora Company API transport (plan 2026-12-16-f4-merge-main R2-7): ONE
// request, nothing else. Its own module so the paged reader
// (lib/server/amphoraListing.ts) and the resource readers and writes
// (lib/server/amphora.ts) both depend on it and never on each other's
// internals: amphora.ts → amphoraListing.ts → amphoraTransport.ts, no cycle.
//
// Auth: `x-api-key` header; the tenant id is a path segment
// (`{base}/{tenant}/...`). Server-only: uses the Amphora key.
import axios from "axios";
// Base, tenant, key and shop: refuses with `ServiceNotConfigured` when this
// environment holds no Amphora keys.
import { amphoraEnv, type AmphoraEnv } from "./serviceEnv";

export type AmphoraMethod = "GET" | "POST" | "PATCH";

export type AmphoraCallOptions = {
  query?: Record<string, string>;
  body?: unknown;
  /** This request's timeout. The paged reader derives it from the caller's remaining total budget. */
  timeout?: number;
  signal?: AbortSignal;
  maxRedirects?: number;
};

/**
 * One request to an absolute Company API URL (a path under the tenant, or a
 * provider's next-page link). The listing reader passes a timeout, an abort signal
 * and `maxRedirects: 0`; writes pass a timeout where their caller set one.
 */
export async function amphoraCall<T = any>(
  cfg: Pick<AmphoraEnv, "apiKey">,
  method: AmphoraMethod,
  url: string,
  opts: AmphoraCallOptions = {}
): Promise<T> {
  const res = await axios.request<T>({
    method,
    url,
    params: opts.query,
    data: opts.body,
    // No timeout unless the caller sets one (the lifecycle's effects do:
    // a timeout there is an answer — "ambiguous" — not a hang).
    ...(opts.timeout !== undefined ? { timeout: opts.timeout } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
    ...(opts.maxRedirects !== undefined ? { maxRedirects: opts.maxRedirects } : {}),
    headers: {
      "x-api-key": cfg.apiKey,
      Accept: "application/json",
      ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    // Callers decide on non-2xx via the thrown error (axios throws by default).
  });
  return res.data;
}

/** One request to a path under this environment's tenant (`{base}/{tenant}{path}`). */
export async function amphoraRequest<T = any>(
  method: AmphoraMethod,
  path: string,
  opts: Pick<AmphoraCallOptions, "query" | "body" | "timeout"> = {}
): Promise<T> {
  const cfg = amphoraEnv();
  return amphoraCall<T>(cfg, method, `${cfg.base}/${encodeURIComponent(cfg.tenant)}${path}`, opts);
}
