import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deadlineCut, timedOut } from "@/lib/budget";
import { shopifyGraphQL } from "@/lib/settlement/shopify";

// The settlement Shopify transport keeps its typed cause (Codex review S2,
// 23 Dec): a provider failure (non-2xx) and the transport's own time-out are
// distinct, and the time-out carries the thrown error untouched, so the one
// classifier (lib/budget.ts) judges it. Real fetch against a node:http server
// on 127.0.0.1.

let server: Server | null = null;
afterEach(async () => {
  vi.unstubAllEnvs();
  const s = server;
  server = null;
  if (s) {
    s.closeAllConnections();
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
});

async function serve(handle: (req: IncomingMessage, res: ServerResponse) => void) {
  server = createServer((req, res) => {
    req.resume();
    req.on("end", () => handle(req, res));
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  vi.stubEnv("SHOPIFY_SHOP_URL", `http://127.0.0.1:${port}`);
  vi.stubEnv("SHOPIFY_ADMIN_TOKEN", "token");
}

describe("shopifyGraphQL's no-answer cause", () => {
  it("a non-2xx is the provider's: cause http with its status", async () => {
    await serve((_req, res) => {
      res.writeHead(503);
      res.end("unavailable");
    });
    const answer = await shopifyGraphQL("{ shop { id } }", {}, 5_000);
    expect(answer).toEqual({ kind: "no-answer", error: "HTTP 503", cause: "http", status: 503 });
  });

  it("its own signal's time-out is the transport's, with the thrown TimeoutError kept for deadlineCut", async () => {
    await serve(() => {
      // Never answers.
    });
    const answer = await shopifyGraphQL("{ shop { id } }", {}, 200);
    expect(answer.kind).toBe("no-answer");
    if (answer.kind !== "no-answer" || answer.cause !== "transport") throw new Error(`expected a transport no-answer, got ${JSON.stringify(answer)}`);
    expect(timedOut(answer.thrown)).toBe(true);
    expect(deadlineCut({ ms: 200, setBy: "deadline" }, answer.thrown, "a read")).not.toBeNull();
    expect(deadlineCut({ ms: 200, setBy: "call-cap" }, answer.thrown, "a read")).toBeNull();
  });

  it("absent credentials: nothing was sent, cause not-configured", async () => {
    vi.stubEnv("SHOPIFY_SHOP_URL", "");
    vi.stubEnv("SHOPIFY_ADMIN_TOKEN", "");
    const answer = await shopifyGraphQL("{ shop { id } }", {}, 5_000);
    expect(answer).toMatchObject({ kind: "no-answer", cause: "not-configured" });
  });
});
