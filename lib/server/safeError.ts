import "server-only";
// The only shape an error takes inside a preview or reconciliation report
// (review F9). `describeError` deliberately includes HTTP response bodies and
// messages, which can carry customer details; a report holds none of that.
// The unrestricted detail goes to the log (console) only, never into the DTO.

export type SafeError = {
  /** Which read or step failed, named by the caller (never from the error). */
  source: string;
  /** The error's class: a library code like `ECONNABORTED`, else its constructor name. */
  class: string;
  /** The HTTP status, when the error carries one. */
  status: number | null;
};

const CODE = /^[A-Z][A-Z0-9_]{0,39}$/;
const NAME = /^[A-Za-z][A-Za-z0-9]{0,39}$/;

export function safeErrorOf(source: string, error: unknown): SafeError {
  const e = error as { code?: unknown; name?: unknown; response?: { status?: unknown }; status?: unknown } | null;
  const code = typeof e?.code === "string" && CODE.test(e.code) ? e.code : null;
  const name = typeof e?.name === "string" && NAME.test(e.name) ? e.name : null;
  const status =
    typeof e?.response?.status === "number" ? e.response.status : typeof e?.status === "number" ? e.status : null;
  return { source, class: code ?? name ?? "unknown", status };
}

export function describeSafeError(e: SafeError): string {
  return `${e.source}: ${e.class}${e.status !== null ? ` (HTTP ${e.status})` : ""}`;
}
