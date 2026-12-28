// The network half of tracking verification: ask the carrier, hand the answer
// to the pure verdicts in lib/trackingVerification. Server-only, and NOT a
// "use server" module (every export of one is a callable endpoint).
//
// Every failure here (timeout, HTTP error, missing credentials) is
// "unreadable": a lookup that told us nothing is not evidence about the parcel,
// so it sends the number to ops rather than refusing or approving it.
import { nacexParts, type CarrierOption } from "@/lib/carriers";
import { correosTrackingEnv, ServiceNotConfigured, track17Env } from "@/lib/server/serviceEnv";
import {
  bpostVerdict,
  correosVerdict,
  nacexVerdict,
  track17Item,
  track17Registration,
  track17Verdict,
  type Track17Registration,
  type Verdict,
  type Verifier,
} from "@/lib/trackingVerification";
import { WAREHOUSE_POSTCODE } from "@/lib/warehouse";

const TIMEOUT_MS = 10_000;

async function get(url: string, headers: Record<string, string> = {}): Promise<Response | null> {
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS), cache: "no-store" });
    return res.ok ? res : null;
  } catch {
    return null;
  }
}

async function correos(number: string): Promise<Verdict> {
  let username: string;
  let password: string;
  try {
    ({ username, password } = correosTrackingEnv());
  } catch (error) {
    if (!(error instanceof ServiceNotConfigured)) throw error;
    console.error(`[carrier-lookup] Correos not read: ${error.message}`);
    return "unreadable";
  }
  const auth = Buffer.from(`${username}:${password}`).toString("base64");
  const res = await get(
    `https://localizador.correos.es/canonico/eventos_envio_servicio_auth/${encodeURIComponent(number)}?codIdioma=ES&indUltEvento=S`,
    { Authorization: `Basic ${auth}` }
  );
  if (!res) return "unreadable";
  try {
    return correosVerdict(await res.json(), number);
  } catch {
    return "unreadable";
  }
}

async function nacex(number: string): Promise<Verdict> {
  const parts = nacexParts(number);
  if (!parts) return "unknown";
  const res = await get(
    `https://www.nacex.es/seguimientoDetalle.do?agencia_origen=${encodeURIComponent(parts.agency)}&numero_albaran=${encodeURIComponent(parts.note)}&externo=N`
  );
  if (!res) return "unreadable";
  // NACEX serves ISO-8859-1; the verdict only reads ASCII markers, so latin1
  // decoding is exact for everything it looks at.
  return nacexVerdict(new TextDecoder("latin1").decode(await res.arrayBuffer()), parts);
}

async function bpost(number: string): Promise<Verdict> {
  const res = await fetch(
    `https://track.bpost.cloud/track/items?itemIdentifier=${encodeURIComponent(number)}`,
    { signal: AbortSignal.timeout(TIMEOUT_MS), cache: "no-store" }
  ).catch(() => null);
  if (!res) return "unreadable";
  try {
    // bpost answers an unknown number with a JSON error body; read it whatever the status.
    return bpostVerdict(await res.json(), number);
  } catch {
    return "unreadable";
  }
}

// ── 17track (official API v2.4, 17track plan R4-1) ─────────────────────────
// One account-wide token (TRACK17_TOKEN, lib/server/serviceEnv). We ALWAYS
// send our proven carrier key, never auto-detect. `register` costs quota once
// per NEW number (re-registering answers -18019901, free); `gettrackinfo` is
// free. Up to 40 numbers per request; 3 requests per second per account.
const TRACK17_BASE = "https://api.17track.net/track/v2.4";
/** 17track's documented maximum numbers per request. */
export const TRACK17_BATCH = 40;

export type Track17Number = { number: string; key: number; postcode?: string };

/** What one request to 17track came back as (never throws). */
export type Track17Call =
  | { kind: "answered"; payload: unknown }
  | { kind: "disabled" } // no token in this environment
  | { kind: "rate-limited" } // HTTP 429: the account's request budget, shared with the agent's tool
  | { kind: "failed"; failure: string }; // timeout, HTTP error (401 …), a body that is not JSON

async function track17Post(path: "register" | "gettrackinfo", body: unknown, timeoutMs: number): Promise<Track17Call> {
  let token: string;
  try {
    ({ token } = track17Env());
  } catch (error) {
    if (!(error instanceof ServiceNotConfigured)) throw error;
    console.error(`[carrier-lookup] 17track not configured: ${error.message}`);
    return { kind: "disabled" };
  }
  let res: Response;
  try {
    res = await fetch(`${TRACK17_BASE}/${path}`, {
      method: "POST",
      headers: { "17token": token, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
      cache: "no-store",
    });
  } catch (error: any) {
    return { kind: "failed", failure: error?.name === "TimeoutError" ? "timeout" : "network" };
  }
  if (res.status === 429) return { kind: "rate-limited" };
  if (!res.ok) return { kind: "failed", failure: `http-${res.status}` };
  try {
    return { kind: "answered", payload: await res.json() };
  } catch {
    return { kind: "failed", failure: "malformed" };
  }
}

const track17Body = (items: readonly Track17Number[]) =>
  items.map((i) => ({ number: i.number, carrier: i.key, ...(i.postcode ? { destination_postal_code: i.postcode } : {}) }));

/** Register numbers with their keys (R4-4). Per number: registered, or the provider's refusal. */
export async function track17Register(
  items: readonly Track17Number[],
  timeoutMs: number = TIMEOUT_MS
): Promise<{ kind: "answered"; outcomes: Track17Registration[] } | Exclude<Track17Call, { kind: "answered" }>> {
  const call = await track17Post("register", track17Body(items), timeoutMs);
  if (call.kind !== "answered") return call;
  return { kind: "answered", outcomes: items.map((i) => track17Registration(call.payload, i.number, i.key)) };
}

/** Read tracking for numbers with their keys (R4-5): per number its verdict and the correlated item (evidence). */
export async function track17TrackInfo(
  items: readonly Track17Number[],
  timeoutMs: number = TIMEOUT_MS
): Promise<
  | { kind: "answered"; results: Array<{ verdict: Verdict; item: Record<string, any> | null }> }
  | Exclude<Track17Call, { kind: "answered" }>
> {
  const call = await track17Post("gettrackinfo", track17Body(items).map(({ number, carrier }) => ({ number, carrier })), timeoutMs);
  if (call.kind !== "answered") return call;
  return {
    kind: "answered",
    results: items.map((i) => {
      const item = track17Item(call.payload, i.number, i.key);
      return { verdict: track17Verdict(item, i.number, i.key), item };
    }),
  };
}

/** The 17track request for a carrier option (its proven key; the warehouse postcode where required). */
export function track17Number(option: CarrierOption, number: string): Track17Number | null {
  if (option.verify !== "track17" || option.track17Key === undefined) return null;
  return { number, key: option.track17Key, ...(option.track17Postcode ? { postcode: WAREHOUSE_POSTCODE } : {}) };
}

/**
 * At submit, 17track is only READ (free): a number someone already
 * registered may already have events. Registration happens after the
 * attempt commits (lib/track17Check.ts, R4-4).
 */
async function track17AtSubmit(option: CarrierOption, number: string): Promise<Verdict> {
  const request = track17Number(option, number);
  if (!request) return "unreadable";
  const answer = await track17TrackInfo([request]);
  return answer.kind === "answered" ? answer.results[0].verdict : "unreadable";
}

const LOOKUPS: Record<Exclude<Verifier, "track17">, (number: string) => Promise<Verdict>> = { correos, nacex, bpost };

/**
 * Ask the carrier the customer picked about a LOCATOR (R4-9: the carrier's form). Never
 * throws: anything that goes wrong, including reading the body, is "unreadable".
 */
export async function verifyWithCarrier(option: CarrierOption, number: string): Promise<Verdict> {
  try {
    if (!option.verify) return "unreadable";
    if (option.verify === "track17") return await track17AtSubmit(option, number);
    return await LOOKUPS[option.verify](number);
  } catch {
    return "unreadable";
  }
}
