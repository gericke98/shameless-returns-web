import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { pickupDatabase } from "./support/pickupDb";

const env = pickupDatabase();
vi.mock("@/db/drizzle", async () =>
  (await import("./support/drizzleMock")).drizzleModule({
    get default() {
      return env.db;
    },
    transact: (s: any) => env.transact(s),
    readQuery: (s: any) => env.readQuery(s),
  })
);

const { verifyReaderRequest } = await import("@/lib/server/pickupReaderAuth");
const { sign, signingString } = await import("@/lib/pickup/readerSignature");

const SECRET = "s".repeat(40);
const NOW = 1_797_800_000_000;

function request(opts: { body?: string; ts?: number; nonce?: string; id?: string; secret?: string; path?: string; signPath?: string } = {}) {
  const body = opts.body ?? '{"a":1}';
  const ts = String(opts.ts ?? NOW);
  const nonce = opts.nonce ?? "nonce-0123456789abcdef";
  const path = opts.path ?? "/api/pickup/observations";
  const sig = sign(opts.secret ?? SECRET, signingString("POST", opts.signPath ?? path, ts, nonce, body));
  const req = new Request(`https://example.test${path}`, {
    method: "POST",
    headers: { "x-reader-id": opts.id ?? "mac-1", "x-reader-timestamp": ts, "x-reader-nonce": nonce, "x-reader-signature": sig },
    body,
  });
  return { req, body };
}

beforeAll(async () => {
  await env.ready;
  process.env.PICKUP_READER_SECRET = SECRET;
  process.env.PICKUP_READER_ID = "mac-1";
});
afterAll(async () => {
  await env.pg.close();
});
beforeEach(async () => {
  await env.reset();
});

describe("verifyReaderRequest", () => {
  it("accepts a correctly signed request once, and refuses its replay", async () => {
    const { req, body } = request();
    expect(await verifyReaderRequest(req, body, NOW)).toEqual({ reader: "mac-1" });
    const again = request();
    expect(await verifyReaderRequest(again.req, again.body, NOW)).toBeNull();
  });

  it("refuses outside the skew window, a wrong reader, a wrong secret, a changed body or path", async () => {
    const stale = request({ ts: NOW - 6 * 60_000, nonce: "nonce-stale-0123456789" });
    expect(await verifyReaderRequest(stale.req, stale.body, NOW)).toBeNull();
    const who = request({ id: "someone", nonce: "nonce-who-0123456789ab" });
    expect(await verifyReaderRequest(who.req, who.body, NOW)).toBeNull();
    const key = request({ secret: "x".repeat(40), nonce: "nonce-key-0123456789ab" });
    expect(await verifyReaderRequest(key.req, key.body, NOW)).toBeNull();
    const tampered = request({ nonce: "nonce-body-0123456789a" });
    expect(await verifyReaderRequest(tampered.req, '{"a":2}', NOW)).toBeNull();
    const moved = request({ nonce: "nonce-path-0123456789a", signPath: "/api/pickup/work" });
    expect(await verifyReaderRequest(moved.req, moved.body, NOW)).toBeNull();
  });

  it("a refused request does not spend its nonce", async () => {
    const bad = request({ secret: "x".repeat(40) });
    expect(await verifyReaderRequest(bad.req, bad.body, NOW)).toBeNull();
    const good = request();
    expect(await verifyReaderRequest(good.req, good.body, NOW)).toEqual({ reader: "mac-1" });
  });

  it("refuses everything when the secret is unset or short", async () => {
    process.env.PICKUP_READER_SECRET = "short";
    const { req, body } = request({ nonce: "nonce-unset-0123456789" });
    expect(await verifyReaderRequest(req, body, NOW)).toBeNull();
    process.env.PICKUP_READER_SECRET = SECRET;
  });
});
