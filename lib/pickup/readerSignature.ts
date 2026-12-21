// The pickup reader's request signature, shared by the Mac reader
// (scripts/pickup-reader/run.ts) and the server (lib/server/pickupReaderAuth.ts).
// HMAC-SHA256 over method, path, timestamp, nonce and the body's SHA-256.
import { createHash, createHmac } from "node:crypto";

export function signingString(method: string, path: string, timestamp: string, nonce: string, body: string): string {
  const bodyHash = createHash("sha256").update(body).digest("hex");
  return [method.toUpperCase(), path, timestamp, nonce, bodyHash].join("\n");
}

export function sign(secret: string, payload: string): string {
  return createHmac("sha256", secret).update(payload).digest("hex");
}
