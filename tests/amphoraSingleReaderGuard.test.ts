import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Plan 2026-12-16-f4-merge-main M1 / R2-7: lib/server/amphoraListing.ts is the
// ONLY paged reader of the Amphora Company API. F4's own pagers
// (`getAllReturnPages`, the `/orders` pager in `getAmphoraOrdersByNames`, the
// lenient `nextAmphoraPage`) read a missing `next_url` as the end and an
// unknown body as `[]`; this guard keeps a second pager from coming back. A
// listing's cursor (`next_url`) is followed in one module only.
//
// The dependency direction is also fixed (P2-4): amphora.ts → amphoraListing.ts
// → amphoraTransport.ts. The core never imports the readers, and the transport
// imports neither.

const ROOTS = ["lib", "app", "db", "scripts", "actions"];
const SOURCE = /\.(ts|tsx)$/;
const CORE = join("lib", "server", "amphoraListing.ts");
const TRANSPORT = join("lib", "server", "amphoraTransport.ts");

function walk(dir: string): string[] {
  let entries: string[] = [];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  return entries.flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return walk(path);
    return SOURCE.test(entry) ? [path] : [];
  });
}

const sources = ROOTS.flatMap(walk);
const imports = (file: string) =>
  Array.from(readFileSync(file, "utf8").matchAll(/from\s+["']([^"']+)["']/g)).map((m) => m[1]);

describe("one Amphora paged reader", () => {
  it("only the core follows a listing cursor (`next_url`)", () => {
    const offenders = sources.filter((f) => f !== CORE && /next_url/.test(readFileSync(f, "utf8")));
    expect(offenders).toEqual([]);
  });

  it("F4's removed pagers stay removed", () => {
    const offenders = sources.filter((f) => /\bgetAllReturnPages\b/.test(readFileSync(f, "utf8")));
    expect(offenders).toEqual([]);
  });

  it("the core imports the transport and never the readers; the transport imports neither", () => {
    expect(imports(CORE)).toContain("./amphoraTransport");
    expect(imports(CORE).filter((m) => /(^|\/)amphora$/.test(m))).toEqual([]);
    expect(imports(TRANSPORT).filter((m) => /amphora(Listing)?$/.test(m))).toEqual([]);
  });
});
