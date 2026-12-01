import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// The endpoints the BUILD actually registered (F1 spec §Enforcement), checked
// after `next build`. Every export of a "use server" module is a public POST
// endpoint, and an inline handler becomes one more (`$$ACTION_n`), so the
// source rules are only half the proof: this reads what Next generated.
//
// Format on Next 16 (Turbopack, confirmed against a real build 2026-12-01):
// `.next/server/server-reference-manifest.json`, `node: { <actionId>: {
// filename, exportedName, workers } }`. The id is opaque now, but every entry
// names its module and export, so the test compares those to the approved list
// and asserts the sets are EQUAL: an extra endpoint (a new export, an inline
// action, a stray "use server") is unexpected, and a missing one is missing.
const ROOT = resolve(__dirname, "..");
const MANIFEST = resolve(ROOT, ".next/server/server-reference-manifest.json");

/** The approved list, spec §4: module → its action exports. */
const APPROVED: Record<string, string[]> = {
  "actions/return.ts": ["submitReturn"],
  "actions/lines.ts": ["setLineSelection", "clearLineSelection"],
  "actions/address.ts": ["saveAddress"],
  "actions/tracking.ts": ["submitTracking"],
  "actions/cancelReturn.ts": ["cancelReturn"],
  "actions/refund.ts": ["settleRow"],
  "actions/shippingFees.ts": ["saveShippingFee"],
  "actions/selfTrackingReview.ts": ["confirmSelfTracking", "rejectSelfTracking"],
  "actions/order.ts": ["lookupOrder"],
  "actions/locale.ts": ["setLocale"],
};


// `npm run build` runs this file right after `next build` with
// REQUIRE_ACTION_MANIFEST=1, so every deploy (preview and production) proves the
// list; there a missing manifest FAILS instead of skipping. A plain `vitest run`
// without a build still skips.
const REQUIRED = process.env.REQUIRE_ACTION_MANIFEST === "1";

describe("the build's manifest", () => {
  it.runIf(REQUIRED)("exists when the build requires the check", () => {
    expect(existsSync(MANIFEST)).toBe(true);
  });
});

describe.skipIf(!existsSync(MANIFEST))("the built server-action endpoints", () => {
  it("are exactly the approved list", () => {
    const manifest = JSON.parse(readFileSync(MANIFEST, "utf8"));
    const entries = Object.values(manifest.node ?? {}) as Array<{ filename?: string; exportedName?: string }>;
    const built = entries.map((e) => `${e.filename}#${e.exportedName}`).sort();
    const expected = Object.entries(APPROVED).flatMap(([file, names]) => names.map((name) => `${file}#${name}`));

    const unexpected = built.filter((label) => !expected.includes(label));
    const missing = expected.filter((label) => !built.includes(label));
    expect({ unexpected, missing }).toEqual({ unexpected: [], missing: [] });
    expect(manifest.edge ?? {}).toEqual({});
  });
});
