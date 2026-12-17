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

/**
 * The exact sum of whole-cent amounts, or null when it does not fit an
 * integer column (plan rev 4.5 F2). Every basket and agreement total goes
 * through here: a line that fits is no proof its sum does (two €12m lines).
 */
export function sumCents(values: readonly number[]): number | null {
  let total = ZERO;
  for (const v of values) {
    if (!Number.isSafeInteger(v) || v < 0) return null;
    total += BigInt(v);
  }
  return toCents(total);
}

/**
 * `cents × percent / 100`, half-up, exact — store credit at 115 % (plan rev
 * 4.5 F2). Null when the result does not fit an integer column.
 */
export function percentCents(cents: number, percent: number): number | null {
  if (!Number.isSafeInteger(cents) || cents < 0 || !Number.isSafeInteger(percent) || percent < 0) return null;
  return toCents(roundHalfUp(BigInt(cents) * BigInt(percent), HUNDRED));
}

/** One line's claim on an allocation: its stable id and its weight in cents. */
export type AllocationWeight = { readonly id: number; readonly weight: number };

/**
 * Split `total` cents across lines in proportion to their weights, exactly,
 * giving out every cent (plan rev 4.5 F6): each line gets the floor of its
 * exact quota `total × w / Σw`, and the cents left over (fewer than the
 * number of lines) go one each to the largest remainders, ties by ascending
 * line id. Never by array position: the same lines in any order get the same
 * shares. When Σ weights is 0 no cent is any line's share and the whole
 * total is `unallocated` (a Stripe charge on a basket with no replacement
 * funds no replacement). Null when a weight or the total is not a
 * non-negative whole number of cents that fits an integer column.
 */
export function allocateCents(
  total: number,
  lines: readonly AllocationWeight[]
): { shares: Map<number, number>; unallocated: number } | null {
  if (!Number.isSafeInteger(total) || toCents(BigInt(total)) === null) return null;
  const ids = new Set<number>();
  for (const l of lines) {
    if (!Number.isSafeInteger(l.id) || ids.has(l.id)) return null;
    if (!Number.isSafeInteger(l.weight) || l.weight < 0) return null;
    ids.add(l.id);
  }
  const T = BigInt(total);
  const sum = lines.reduce((s, l) => s + BigInt(l.weight), ZERO);
  const shares = new Map<number, number>(lines.map((l) => [l.id, 0]));
  if (T === ZERO || sum === ZERO) return { shares, unallocated: total };
  const quotas = lines.map((l) => {
    const exact = T * BigInt(l.weight);
    return { id: l.id, floor: exact / sum, remainder: exact % sum };
  });
  let left = T - quotas.reduce((s, q) => s + q.floor, ZERO);
  const byRemainder = [...quotas].sort((a, b) =>
    a.remainder === b.remainder ? a.id - b.id : a.remainder > b.remainder ? -1 : 1
  );
  const extra = new Set<number>();
  for (const q of byRemainder) {
    if (left === ZERO) break;
    extra.add(q.id);
    left -= ONE;
  }
  for (const q of quotas) shares.set(q.id, Number(q.floor + (extra.has(q.id) ? ONE : ZERO)));
  return { shares, unallocated: 0 };
}
