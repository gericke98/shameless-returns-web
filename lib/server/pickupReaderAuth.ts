import "server-only";
// The pickup reader's request signature (plan 2026-12-20-pickup-point-mac-
// reader.md §3, Codex round 2 #8): HMAC-SHA256 with a shared secret over the
// method, path, timestamp, nonce and the SHA-256 of the body. A request is
// accepted once: inside a 5-minute skew window, from the one configured
// reader id, with a nonce never seen before (reader_nonces, claimed in the
// same statement that checks it). Replay-protection principles as in
// RFC 9421 §7.2.2. Node's crypto (createHmac, timingSafeEqual).
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { verifiedByReaderSignature, type ReaderGrant } from "./identity";
import { claimNonce } from "./pickupReaderStore";

export const SKEW_MS = 5 * 60_000;

/** The string both sides sign. Exported for the reader script and the tests. */
export function signingString(method: string, path: string, timestamp: string, nonce: string, body: string): string {
  const bodyHash = createHash("sha256").update(body).digest("hex");
  return [method.toUpperCase(), path, timestamp, nonce, bodyHash].join("\n");
}

export function sign(secret: string, payload: string): string {
  return createHmac("sha256", secret).update(payload).digest("hex");
}

const NONCE = /^[A-Za-z0-9_-]{16,128}$/;

/**
 * The grant for a request whose signature, reader id, timestamp and nonce
 * all check out; null for anything else. `body` is the raw request body.
 */
export async function verifyReaderRequest(req: Request, body: string, now: number = Date.now()): Promise<ReaderGrant | null> {
  const secret = process.env.PICKUP_READER_SECRET;
  const readerId = process.env.PICKUP_READER_ID;
  if (!secret || secret.length < 32 || !readerId) return null;

  const id = req.headers.get("x-reader-id") ?? "";
  const timestamp = req.headers.get("x-reader-timestamp") ?? "";
  const nonce = req.headers.get("x-reader-nonce") ?? "";
  const signature = req.headers.get("x-reader-signature") ?? "";
  if (id !== readerId || !/^\d{10,16}$/.test(timestamp) || !NONCE.test(nonce) || !/^[0-9a-f]{64}$/.test(signature)) {
    return null;
  }
  if (Math.abs(now - Number(timestamp)) > SKEW_MS) return null;

  const path = new URL(req.url).pathname;
  const expected = Buffer.from(sign(secret, signingString(req.method, path, timestamp, nonce, body)), "hex");
  const sent = Buffer.from(signature, "hex");
  if (sent.length !== expected.length || !timingSafeEqual(sent, expected)) return null;

  // Last: a valid request spends its nonce, so a replay of it is refused.
  if (!(await claimNonce(nonce))) return null;
  return verifiedByReaderSignature(readerId);
}
