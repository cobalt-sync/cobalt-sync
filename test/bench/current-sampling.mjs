// Exact finite-population detection model for checking file digests. This
// does not authorize a sync operation or estimate how often edits occur.
import assert from "node:assert/strict";

const count = 100000;
const budgets = [300, 3000];
function detection(population, changed, draws) {
  // P(miss) = choose(N - K, n) / choose(N, n). Multiply the shorter of
  // the two equivalent products, in log space for the small probabilities.
  if (!changed || !draws) return 0;
  if (draws + changed > population) return 1;
  let logMiss = 0;
  for (let i = 0; i < Math.min(changed, draws); i++)
    logMiss += Math.log1p(-Math.max(changed, draws) / (population - i));
  return -Math.expm1(logMiss);
}
function needed(changed, target) {
  let lo = 0,
    hi = count;
  while (lo < hi) {
    const n = Math.floor((lo + hi) / 2);
    if (detection(count, changed, n) >= target) hi = n;
    else lo = n + 1;
  }
  return lo;
}
// Enumerate small populations independently, including zero and full samples.
for (let total = 1; total <= 10; total++) {
  for (let k = 0; k <= total; k++) {
    const seen = Array(total + 1).fill(0),
      hits = seen.slice();
    for (let mask = 0; mask < 2 ** total; mask++) {
      const n = mask.toString(2).split("1").length - 1;
      seen[n]++;
      if (mask & (2 ** k - 1)) hits[n]++;
    }
    for (let n = 0; n <= total; n++)
      assert.ok(Math.abs(detection(total, k, n) - hits[n] / seen[n]) < 1e-12);
  }
}
const probabilities = [1, 10, 100, 1000].map((changed) => ({
  changed,
  chanceOfAtLeastOne: budgets.map((draws) => detection(count, changed, draws)),
  sampleFor95Percent: needed(changed, 0.95),
  sampleFor99Percent: needed(changed, 0.99),
}));
assert.equal(probabilities[0].sampleFor95Percent, 95000);
const rotating = budgets.map((draws) => {
  const rounds = Math.ceil(count / draws);
  return {
    draws,
    rounds,
    onePersistentEditIndependent: 1 - (1 - draws / count) ** rounds,
    onePersistentEditWithoutRepeats: Math.min(1, (rounds * draws) / count),
  };
});
console.log(
  JSON.stringify({ count, budgets, probabilities, rotating }, null, 2),
);
