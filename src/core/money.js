// Exact arithmetic on amounts in minor units. Everything is integers; where a product can pass
// 2^53 it is computed with BigInt. Two implementations must get the same cent.

const isAmount = (n) => Number.isSafeInteger(n) && n >= 0;

/**
 * Split `total` by weights, exactly (for profiles that divide an amount): every part gets the whole units its
 * weight earns; what is left over goes, one unit each, to the parts with the largest remainder,
 * the earlier part first among equals. The parts always add up to `total`.
 * @param {number} total
 * @param {number[]} weights  positive integers
 * @returns {number[]}
 */
export function allocate(total, weights) {
  if (!isAmount(total) || !weights.length || weights.some((w) => !Number.isSafeInteger(w) || w < 1)) throw new RangeError('allocate: a non-negative integer and positive integer weights');
  const T = BigInt(total);
  const sum = weights.reduce((a, w) => a + BigInt(w), 0n);
  const parts = weights.map((w, i) => ({ i, whole: (T * BigInt(w)) / sum, rest: (T * BigInt(w)) % sum }));
  let left = Number(T - parts.reduce((a, p) => a + p.whole, 0n));
  for (const p of [...parts].sort((a, b) => (a.rest === b.rest ? a.i - b.i : a.rest > b.rest ? -1 : 1))) {
    if (left-- <= 0) break;
    p.whole += 1n;
  }
  return parts.map((p) => Number(p.whole));
}

/**
 * Convert an amount at a rate given as two integers, rounding down (spec §9.6): the result in minor
 * units of the target asset is floor(amount × num / den). Null if it is not an amount any more.
 */
export function convert(amount_minor, num, den) {
  if (!isAmount(amount_minor) || !Number.isSafeInteger(num) || !Number.isSafeInteger(den) || num < 1 || den < 1) return null;
  const out = (BigInt(amount_minor) * BigInt(num)) / BigInt(den);
  return out <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(out) : null;
}
