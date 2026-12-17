// Exact decimal money (plan 2026-12-15 rev 4.2 Q1 + rev 4.3 #1): the ONE
// parser every stored paid unit (`productsorder.price`, through
// lib/basket.ts `paidUnitFraction`) and every Shopify money field
// (`price`, `compareAtPrice`, through lib/variantFacts.ts `toVariantFact`)
// goes through, and the one rounding rule.
//
// Amounts are exact fractions of a cent in BigInt — no float, no epsilon.
// BigInt values are built with the `BigInt()` constructor: tsconfig targets
// ES2017, which has no `123n` literals.
//
// Pure — no db, no env, no network — so the client and the server share it.

/** An exact, non-negative amount in cents: `n / d` (d > 0, reduced). */
export type CentsFraction = { readonly n: bigint; readonly d: bigint };

/** The largest value a Postgres `integer` column holds: money above it is refused before persistence. */
export const MAX_CENTS = 2147483647;

const ZERO = BigInt(0);
const ONE = BigInt(1);
const TWO = BigInt(2);
const TEN = BigInt(10);
const HUNDRED = BigInt(100);

function gcd(a: bigint, b: bigint): bigint {
  while (b !== ZERO) [a, b] = [b, a % b];
  return a;
}

/**
 * A finite, non-negative decimal amount in euros ("26.6", "10.005", 55,
 * "0") as exact cents, with the number of decimals it was written with.
 * Null for anything else: empty, signed, exponent notation, a non-number,
 * more than one point. A number is read through its shortest decimal
 * spelling (`String(26.6)` = "26.6"); one that spells with an exponent is
 * refused.
 */
export function decimalCents(value: unknown): (CentsFraction & { readonly decimals: number }) | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const text = String(value).trim();
  const m = /^(\d+)(?:\.(\d+))?$/.exec(text);
  if (!m) return null;
  const decimals = (m[2] ?? "").length;
  const digits = BigInt(m[1] + (m[2] ?? ""));
  let n = digits * HUNDRED;
  let d = TEN ** BigInt(decimals);
  const g = gcd(n, d);
  if (g > ONE) {
    n /= g;
    d /= g;
  }
  return { n, d, decimals };
}

/**
 * `n / d` rounded half-up to a whole cent: floor((2n + d) / (2d)). For
 * non-negative operands BigInt division truncates, which is floor.
 * 100.5 → 101; anything below .5 rounds down, exactly.
 */
export function roundHalfUp(n: bigint, d: bigint): bigint {
  return (TWO * n + d) / (TWO * d);
}

/** A BigInt count of cents as a number, or null when it does not fit an integer column. */
export function toCents(value: bigint): number | null {
  return value >= ZERO && value <= BigInt(MAX_CENTS) ? Number(value) : null;
}

/**
 * A Shopify Money field (`price`, `compareAtPrice`: a decimal string such as
 * "55.00") in whole cents. Null when it is not a valid non-negative decimal
 * with at most 2 decimals — the caller decides what "unreadable" means for
 * its field. Same parser as the paid unit (`decimalCents`).
 */
export function shopifyMoneyCents(value: unknown): number | null {
  const parsed = decimalCents(value);
  if (!parsed || parsed.decimals > 2 || parsed.d !== ONE) return null;
  return toCents(parsed.n);
}
