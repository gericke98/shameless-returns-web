// Pure — ONE identity for a carrier tracking number (17track plan R4-7,
// corrected by R4-9). Two values, never confused:
//
// - the LOCATOR is the carrier's own form: what was typed with Unicode
//   whitespace and format characters removed, the separators `-` `.` `/`
//   KEPT, upper-cased. It is what we store, show, send to carrier lookups and
//   pin at Amphora (write-once: NACEX "7280/13972666" must arrive with its
//   slash, R4-9);
// - the KEY is its CANONICAL form: upper-case, every character outside ASCII
//   [A-Za-z0-9] removed. It is the identity — the claim, every held-number
//   check and every comparison. The database's generated
//   `tracking_attempts.number_key` is the same function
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
 * The LOCATOR for what a person or a provider typed (whitespace and format
 * characters removed, separators kept, upper-cased), or null when it must be
 * refused (a character outside the accepted set, or no letter or digit at
 * all). Idempotent: a locator is its own locator. Because the accepted set is
 * ASCII plus what is removed here, a locator holds only ASCII alphanumerics
 * and `-./`, so the SQL key of a stored locator equals the JS key.
 */
export function acceptTrackingNumber(raw: string): string | null {
  if (!ACCEPTED.test(raw)) return null;
  const locator = raw.replace(/[\p{White_Space}\p{Cf}]/gu, "").toUpperCase();
  return canonicalTrackingNumber(locator) === "" ? null : locator;
}

/** Two numbers are the same parcel number when their canonical forms are equal. */
export function sameTrackingNumber(a: unknown, b: unknown): boolean {
  return typeof a === "string" && typeof b === "string" && canonicalTrackingNumber(a) !== "" &&
    canonicalTrackingNumber(a) === canonicalTrackingNumber(b);
}
