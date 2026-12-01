// The ONE way a caught error becomes text that leaves the process: a log line,
// an ops alert, a cron response. Pure.
//
// Why it exists:
// - Five alert sites each wrote their own
//   `${error?.response?.data || error?.message || error}`. When an API answers
//   with a JSON body, `response.data` is an object, and interpolating it prints
//   "[object Object]" — which is all ops got when Amphora refused the
//   self-booked approvals for #312783 and #312737 (2026-11-23).
// - Database errors carry customer data. drizzle-orm >= 0.44 throws
//   `DrizzleQueryError`, whose message, stack and own `params` hold every
//   bound value of the failed query (emails, addresses). The driver's own
//   error (`cause`, Neon's `NeonDbError`) has a Postgres `detail` that quotes
//   key values ("Key (email)=(…) already exists"). Santi, 2026-12-01: report
//   the driver error only. So a database error is described by its Postgres
//   code and message plus the failed query's TEXT — never params, never detail.
//
// `console.error("…", error)` prints an error object with util.inspect, own
// properties included, so passing the raw object is a leak too: every sink
// passes `describeError(error)` (one line) or `describeErrorWithStack(error)`.
import { DrizzleQueryError } from "drizzle-orm";
import { NeonDbError } from "@neondatabase/serverless";

/** Long enough for an API's validation errors, short enough for an email. */
const MAX_LENGTH = 2000;

function serialise(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/** A Postgres driver error, as Postgres reported it: SQLSTATE and message only. */
function driverError(error: unknown): string {
  const e = error as any;
  if (!e) return "(no driver error)";
  const code = typeof e.code === "string" && e.code ? e.code : "(no code)";
  const message = typeof e.message === "string" ? e.message : serialise(e);
  return `Postgres ${code}: ${message}`;
}

function describeUnbounded(error: unknown): string {
  const e = error as any;
  if (error instanceof DrizzleQueryError) {
    return `${driverError(error.cause)} — failed query: ${error.query}`;
  }
  if (error instanceof NeonDbError) return driverError(error);
  if (e?.response !== undefined && e?.response !== null) {
    // An HTTP client error (axios): the status and the body the API sent are
    // the diagnosis; the client's own message ("Request failed with status
    // code 422") says less than both.
    const status = e.response.status;
    const body = e.response.data;
    const shown = body === undefined || body === null || body === "" ? e.message : serialise(body);
    return status ? `HTTP ${status}: ${shown}` : serialise(shown);
  }
  if (error instanceof Error) return error.message;
  return serialise(error);
}

export function describeError(error: unknown): string {
  const text = describeUnbounded(error);
  return text.length > MAX_LENGTH ? `${text.slice(0, MAX_LENGTH)}… (truncated)` : text;
}

/**
 * `describeError` plus the stack FRAMES, for logs and alerts that need to say
 * where it was thrown. Only the `    at …` lines of `error.stack` are kept: the
 * stack's first lines repeat the message, which for a database error is the
 * very text this module exists to keep out.
 */
export function describeErrorWithStack(error: unknown): string {
  const stack = error instanceof Error && typeof error.stack === "string" ? error.stack : "";
  const frames = stack.split("\n").filter((line) => /^\s+at /.test(line));
  const name = error instanceof Error ? `${error.name}: ` : "";
  return [`${name}${describeError(error)}`, ...frames].join("\n");
}
