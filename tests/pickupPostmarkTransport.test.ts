import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

// The Postmark send's TRANSPORT (plan 2026-12-23-f4-pickup-integration.md
// §5.2 D1; Codex review B2): the real axios against a real local HTTP server
// on 127.0.0.1 — no axios mock — so the two properties are the transport's,
// not a stub's:
//   · a body streamed slowly past the allocation ends within the bound, as
//     uncertain (axios `timeout` alone stops timing once headers arrive);
//   · a 307 is never followed: exactly one POST, uncertain.

// The ledger and the database are not reached by sendViaPostmark; the module
// imports them, so they are stubbed to keep the import free of a database.
vi.mock("@/lib/server/pickupStore", () => ({ LOCK_NOT_AVAILABLE: "55P03" }));

const { sendViaPostmark } = await import("@/lib/server/pickupNotices");

let server: Server | null = null;
afterEach(async () => {
  const s = server;
  server = null;
  if (s) {
    s.closeAllConnections();
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
});

/** A server on 127.0.0.1 answering with `handle`; returns its base URL and the requests it received. */
async function serve(handle: (req: IncomingMessage, res: ServerResponse) => void) {
  const requests: { method: string; url: string }[] = [];
  server = createServer((req, res) => {
    requests.push({ method: req.method ?? "", url: req.url ?? "" });
    req.resume();
    req.on("end", () => handle(req, res));
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  return { base: `http://127.0.0.1:${port}`, requests };
}

const payload = { From: "a@example.com", To: "b@example.com", Subject: "s", HtmlBody: "<p>x</p>" };

describe("sendViaPostmark's transport", () => {
  it("a body streamed slowly past the allocation is cut at the bound and is uncertain", async () => {
    const timers: NodeJS.Timeout[] = [];
    const { base, requests } = await serve((_req, res) => {
      // Headers at once, then one byte every 50 ms for ~10 s: each byte well
      // inside any socket inactivity timeout, the whole far past the bound.
      res.writeHead(200, { "Content-Type": "application/json" });
      res.write("{");
      let n = 0;
      const t = setInterval(() => {
        n += 1;
        if (n > 200) {
          clearInterval(t);
          res.end(`"ErrorCode":0,"MessageID":"late"}`);
          return;
        }
        res.write(" ");
      }, 50);
      timers.push(t);
      res.on("close", () => clearInterval(t));
    });
    const bound = 400;
    const started = Date.now();
    const outcome = await sendViaPostmark(payload, "token", { ms: bound, setBy: "deadline" }, `${base}/email`);
    const elapsed = Date.now() - started;
    timers.forEach(clearInterval);

    expect(outcome.kind).toBe("uncertain");
    // Within the bound (plus scheduling slack), not the ~10 s the body takes.
    expect(elapsed).toBeLessThan(bound + 1_000);
    expect(requests).toHaveLength(1);
  });

  it("a 307 is not followed: exactly one POST, uncertain", async () => {
    const { base, requests } = await serve((req, res) => {
      if (req.url === "/email") {
        res.writeHead(307, { Location: "/elsewhere" });
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ErrorCode: 0, MessageID: "replayed" }));
    });
    const outcome = await sendViaPostmark(payload, "token", { ms: 5_000, setBy: "call-cap" }, `${base}/email`);

    expect(outcome.kind).toBe("uncertain");
    expect(requests).toEqual([{ method: "POST", url: "/email" }]);
  });
});
