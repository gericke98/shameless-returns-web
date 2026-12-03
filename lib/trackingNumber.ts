// Pure — ONE identity for a carrier tracking number (17track plan R4-7).
//
// The number we compare, store, claim and send to a carrier is its CANONICAL
// form: upper-case, every character outside ASCII [A-Za-z0-9] removed. The
// database's generated `tracking_attempts.number_key` is the same function
// (drizzle/0021: `upper(regexp_replace(locator, '[^A-Za-z0-9]', '', 'g'))`) —
// identical by construction, because the class is ASCII-only — so the claim
// index, every held-number check and every JS comparison agree on what "the
// same number" is. Before 0021 JS removed `\s` (Unicode whitespace) while SQL
// removed POSIX `\s`, and `1Z ABC` was one number to the verifier and two
// to the UNIQUE index (Codex t17 r4 P1).
//
// Input is REFUSED, not cleaned, when it holds anything but ASCII letters and
// digits, Unicode whitespace (\p{White_Space}), Unicode format characters
// (\p{Cf}: zero-width spaces, BOMs a copy-paste brings along) or the
// separators carriers print (`-`, `.`, `/`). A number with any other
// character is not a number we can prove is the parcel's, so nothing is
// written and the customer is asked again.

const ACCEPTED = /^[A-Za-z0-9\p{White_Space}\p{Cf}\-./]*$/u;

/** The canonical form: upper-case, only ASCII letters and digits. */
export function canonicalTrackingNumber(raw: string): string {
  return raw.replace(/[^A-Za-z0-9]/g, "").toUpperCase();
}

/**
 * The canonical number for what a person or a provider typed, or null when
 * it must be refused (a character outside the accepted set, or nothing left
 * once the separators are removed).
 */
export function acceptTrackingNumber(raw: string): string | null {
  if (!ACCEPTED.test(raw)) return null;
  const canonical = canonicalTrackingNumber(raw);
  return canonical === "" ? null : canonical;
}

/** Two numbers are the same parcel number when their canonical forms are equal. */
export function sameTrackingNumber(a: unknown, b: unknown): boolean {
  return typeof a === "string" && typeof b === "string" && canonicalTrackingNumber(a) !== "" &&
    canonicalTrackingNumber(a) === canonicalTrackingNumber(b);
}
