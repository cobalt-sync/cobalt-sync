// This experiment only runs in the private XCTest host. It never changes
// what a regular sync client accepts as a complete verification.
import { idleChecks } from "../../plugin/current-idle.ts";
import { currentReplica } from "../../shared/current-replica.mjs";
import { journal } from "../../shared/current-journal.mjs";

const elapsed = (start) => Math.round(performance.now() - start);
function requireResult(value, message) {
  if (!value) throw Error(message);
}

// The ordinary replica schedules up to eight comparisons in one turn.
// Coalesce that group into one bridge message without changing its ordering.
function batchMatches(call, absolute) {
  let pending = [];
  async function flush() {
    const batch = pending;
    pending = [];
    try {
      const names = batch.map((x) => absolute(x.path));
      const values = await call("hashes", "", JSON.stringify(names));
      requireResult(
        Array.isArray(values) && values.length === batch.length,
        "Incomplete native comparison",
      );
      const hashes = values.map((v) =>
        Buffer.from(v, "base64").toString("hex"),
      );
      requireResult(
        hashes.every((v) => v.length === 64),
        "Invalid native digest",
      );
      batch.forEach((item, i) => item.resolve(hashes[i] === item.digest));
    } catch (e) {
      for (const item of batch) item.reject(e);
    }
  }
  return (path, digest) =>
    new Promise((resolve, reject) => {
      pending.push({ path, digest, resolve, reject });
      if (pending.length === 1) queueMicrotask(flush);
    });
}

// A uniform sample without replacement, using rejection to avoid modulo bias.
function draw(rows, count) {
  const pool = rows.slice();
  const buffer = new Uint32Array(4096);
  let cursor = buffer.length;
  for (let i = 0; i < count; i++) {
    const remaining = pool.length - i;
    const limit = Math.floor(2 ** 32 / remaining) * remaining;
    let num;
    do {
      if (cursor === buffer.length) {
        crypto.getRandomValues(buffer);
        cursor = 0;
      }
      num = buffer[cursor++];
    } while (num >= limit);
    const j = i + (num % remaining);
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return pool.slice(0, count).map(([, row]) => row);
}

export async function compareVerification({
  disk,
  absolute,
  call,
  client,
  remote,
  path,
  count,
  openStore,
  samplesOnly = false,
}) {
  requireResult(count >= 50000, "Expected a large vault");
  const regular = disk.matches.bind(disk);
  const native = batchMatches(call, absolute);
  const report = { count, audits: [], samples: [] };
  const progress = (x) => call("progress", "", JSON.stringify(x));
  async function full(method, matches) {
    let compared = 0;
    disk.matches = (...args) => {
      compared++;
      return matches(...args);
    };
    const replica = await currentReplica(client, {
      disk,
      store: await openStore(),
      remote,
      yieldWork: idleChecks(() => false),
    });
    const first = await replica.start(new Set([path]));
    requireResult(
      first.checking && compared === 1,
      "Active note verification failed",
    );
    compared = 0;
    const start = performance.now();
    const result = await replica.audit();
    const auditMs = elapsed(start);
    requireResult(
      compared === count &&
        !result.checking &&
        !result.more &&
        !result.writes &&
        !result.published &&
        !result.review.length,
      "Incomplete file audit",
    );
    const run = { method, compared, auditMs };
    report.audits.push(run);
    await progress(run);
  }
  // Measure both complete passes against exactly the same on-disk files.
  if (!samplesOnly) {
    await full("native", native);
    await full("webKit", regular);
  }
  const start = performance.now();
  const { rows } = await journal(
    client,
    await openStore(),
    crypto.subtle,
  ).load();
  requireResult(rows.length === count, "Incomplete baseline");
  report.indexMs = elapsed(start);
  const selected = draw(rows, 3000);
  const paths = new Set(selected.map((row) => row.path));
  requireResult(paths.size === 3000, "Sample contained duplicates");
  // Construct an explicit counterexample. Pick a real PNG outside the
  // sample, then replace it with a different valid PNG of the same size.
  const [, target] = rows.find(
    ([, row]) => !paths.has(row.path) && row.path.endsWith(".png"),
  );
  const [, other] = rows.find(
    ([, row]) =>
      row.path.endsWith(".png") &&
      row.digest !== target.digest &&
      row.size === target.size,
  );
  const before = await disk.stat(target.path);
  await call("swapImage", absolute(target.path), absolute(other.path));
  const after = await disk.stat(target.path);
  requireResult(
    before.size === after.size && Math.abs(before.mtime - after.mtime) < 0.01,
    "Metadata mismatch",
  );
  for (const [method, matches] of [
    ["webKit", regular],
    ["native", native],
  ]) {
    const yieldWork = idleChecks(() => false);
    const start = performance.now();
    let offset = 0;
    for (const end of [300, 3000]) {
      while (offset < end) {
        const next = Math.min(offset + 8, end);
        const results = await Promise.all(
          selected
            .slice(offset, next)
            .map((row) => matches(row.path, row.digest)),
        );
        requireResult(results.every(Boolean), "Unexpected sampled change");
        offset = next;
        await yieldWork();
      }
      report.samples.push({ method, files: end, ms: elapsed(start) });
    }
    requireResult(
      !(await matches(target.path, target.digest)),
      "Missed the changed PNG",
    );
    requireResult(
      await matches(target.path, other.digest),
      "Unexpected replacement bytes",
    );
  }
  report.hiddenPng = {
    unchangedSize: true,
    unchangedTimeWithinMs: 0.01,
    excludedFromSample: true,
    detectedByBothDirectChecks: true,
  };
  return report;
}
