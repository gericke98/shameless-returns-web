/**
 * The pickup reader, on Santi's Mac (plan docs/superpowers/plans/
 * 2026-12-20-pickup-point-mac-reader.md §3). launchd starts it every hour
 * (scripts/pickup-reader/com.shameless.pickup-reader.plist); the server says
 * whether there is anything to read.
 *
 * For each assigned GLS parcel: a fresh, isolated Chrome context (Playwright,
 * real Chrome, headless) opens the carrier link the server issued and
 * observes GLS's own `expeditions/find` response (Playwright response
 * observation). Only the allow-listed fields leave this Mac; the consignee's
 * phone, email and collection QR are dropped here (and again on the server).
 * A page that is not GLS's answer — a challenge, a block, a timeout — is
 * reported as a read failure and never worked around. It never emails
 * anyone and never writes to Shopify.
 *
 * Config: ~/.config/shameless/pickup-reader.env (chmod 600), or the file
 * PICKUP_READER_CONFIG names:
 *   PICKUP_READER_URL=https://<returns-web host>
 *   PICKUP_READER_ID=<id the server expects>
 *   PICKUP_READER_SECRET=<shared secret, ≥ 32 chars>
 *
 *   npx tsx --tsconfig tsconfig.scripts.json scripts/pickup-reader/run.ts [--dry]
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { chromium, type Browser } from "playwright";
import { allowListGls, toFoundShape } from "@/lib/pickup/glsObservation";
import { sign, signingString } from "@/lib/pickup/readerSignature";
import { parseGlsLink, READ_FAILURES, type ReadFailure } from "@/lib/pickup/readerProtocol";

type Item = { orderId: string; carrier: string; url: string };

function loadConfig() {
  // PICKUP_READER_CONFIG names another file (a local proof run against localhost).
  const file = process.env.PICKUP_READER_CONFIG || join(homedir(), ".config", "shameless", "pickup-reader.env");
  const env: Record<string, string> = {};
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*)\s*$/);
    if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
  for (const k of ["PICKUP_READER_URL", "PICKUP_READER_ID", "PICKUP_READER_SECRET"]) {
    if (!env[k]) throw new Error(`${file}: ${k} is missing`);
  }
  return { base: env.PICKUP_READER_URL.replace(/\/+$/, ""), id: env.PICKUP_READER_ID, secret: env.PICKUP_READER_SECRET };
}

async function signedFetch(cfg: ReturnType<typeof loadConfig>, method: "GET" | "POST", path: string, body = "") {
  const ts = String(Date.now());
  const nonce = randomBytes(18).toString("base64url");
  const signature = sign(cfg.secret, signingString(method, path, ts, nonce, body));
  const res = await fetch(`${cfg.base}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      "x-reader-id": cfg.id,
      "x-reader-timestamp": ts,
      "x-reader-nonce": nonce,
      "x-reader-signature": signature,
    },
    ...(method === "POST" ? { body } : {}),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`${method} ${path}: HTTP ${res.status}`);
  return res.json();
}

type ReadResult = { kind: "observed"; reference: string; found: unknown } | { kind: "failed"; detail: ReadFailure };

const FIND = "https://api.consignee.gls-spain.es/api/v5/expeditions/find";

/**
 * One parcel, in a fresh browser context. Only GLS Spain's own tracking link
 * is opened, and only the page's own `expeditions/find` POST for THIS link's
 * carrier number and postcode is kept (GLS does not echo the reference in its
 * answer, so the request is what binds the answer to the parcel).
 */
async function readGls(browser: Browser, url: string): Promise<ReadResult> {
  const link = parseGlsLink(url);
  if (!link) return { kind: "failed", detail: "bad_link" };
  const context = await browser.newContext({ locale: "es-ES", timezoneId: "Europe/Madrid" });
  try {
    const page = await context.newPage();
    const answer = page
      .waitForResponse((r) => r.request().method() === "POST" && r.url() === FIND, { timeout: 30_000 })
      .catch(() => null);
    const nav = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 }).catch(() => null);
    if (!nav || nav.status() >= 400) return { kind: "failed", detail: "page_http" };
    const res = await answer;
    if (!res) return { kind: "failed", detail: "no_answer" };
    if (res.status() !== 200) return { kind: "failed", detail: "find_http" };
    let asked: any = null;
    try {
      asked = JSON.parse(res.request().postData() ?? "null");
    } catch {
      asked = null;
    }
    if (asked?.find?.reference !== link.reference || asked?.find?.destination?.address?.postalCode !== link.postalCode) {
      return { kind: "failed", detail: "not_bound" };
    }
    const kept = allowListGls(await res.json().catch(() => null));
    if (!kept.ok) return { kind: "failed", detail: "shape" };
    return { kind: "observed", reference: link.reference, found: toFoundShape(kept.observation) };
  } finally {
    await context.close();
  }
}

async function main() {
  const { values } = parseArgs({ options: { dry: { type: "boolean", default: false } } });
  const cfg = loadConfig();
  const { work } = (await signedFetch(cfg, "GET", "/api/pickup/work")) as { work: { runId: string; madridDate: string; items: Item[] } | null };
  if (!work || work.items.length === 0) {
    console.log(`[pickup-reader] nothing to read${work ? ` (run ${work.madridDate})` : ""}`);
    return;
  }
  console.log(`[pickup-reader] run ${work.madridDate}: ${work.items.length} parcel(s)`);
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    for (const item of work.items) {
      const result: ReadResult = item.carrier === "GLS"
        ? await readGls(browser, item.url)
        : { kind: "failed", detail: "not_read_by_mac" };
      const body = JSON.stringify({ runId: work.runId, orderId: item.orderId, url: item.url,
        result: result.kind === "observed"
          ? { kind: "observed", carrier: "GLS", reference: result.reference, found: result.found }
          : result });
      if (values.dry) {
        console.log(`[pickup-reader] DRY ${item.orderId}: ${result.kind}${result.kind === "failed" ? ` (${result.detail})` : ""}`);
      } else {
        const out = await signedFetch(cfg, "POST", "/api/pickup/observations", body);
        console.log(`[pickup-reader] ${item.orderId}: ${result.kind}${result.kind === "failed" ? ` (${result.detail})` : ""}, recorded=${out.recorded}`);
      }
      // A challenge, block or timeout ends the run: the rest stay pending and
      // the server's coverage check reports the run as incomplete.
      if (result.kind === "failed" && READ_FAILURES[result.detail].stop) {
        console.error(`[pickup-reader] stopping: ${result.detail}`);
        process.exitCode = 1;
        break;
      }
      await new Promise((r) => setTimeout(r, 2_000));
    }
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error(`[pickup-reader] ${error?.message ?? error}`);
  process.exitCode = 1;
});
