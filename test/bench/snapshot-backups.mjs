// Run with node test/bench/snapshot-backups.mjs. Synthetic data only.
// Keep the current file set constant while accumulating edits. Measure
// unchanged server reads separately from full copy and verification.
// Each stage also checks that the copied database opens with the same root.
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { startPairedServer } from "../../server/paired-host.mjs";
import { openVault } from "../../server/snapshot-vault.mjs";
import { backupPaired } from "../../server/paired-backup.mjs";
import { post } from "../dashboard-fixture.mjs";
import { prepareVault } from "../../shared/snapshot-setup.mjs";
import {
  IndexedFiles,
  prepareBatch,
  signSuccessor,
  inventory,
  applyPublication,
} from "../../shared/current-client.mjs";
import { commitment } from "../../shared/current-wire.mjs";
import { id } from "../../shared/wire.mjs";
const dir = mkdtempSync(join(tmpdir(), "cobalt-release-backup-"));
try {
  const host = await startPairedServer({ dir, setup: true });
  let c;
  try {
    const raw = await prepareVault(
      "http://127.0.0.1:" + host.port,
      readFileSync(join(dir, "setup-code.txt"), "utf8").trim(),
      "Testing",
      "Mac",
    ).create(post);
    c = { ...raw, activation: raw.recovered };
  } finally {
    await host.close();
  }
  const db = openVault(dir).openActive();
  try {
    const view = { sequence: 0, names: 0, files: new IndexedFiles() },
      slots = Array.from({ length: 50 }, () => id());
    const entry = (k, n) => ({
      slot: slots[k],
      value:
        k < 5
          ? {
              path: "image-" + k + ".jpg",
              bytes: Buffer.alloc(512 * 1024, n % 251),
            }
          : {
              path: "note-" + k + ".md",
              text: "edit " + n + "." + "x".repeat(2048),
            },
    });
    function publish(update) {
      const sequence = view.sequence + 1,
        write = prepareBatch(c, sequence, view, update);
      write.head = signSuccessor(
        c,
        view,
        commitment(inventory(view)),
        write.packet,
      );
      assert.equal(db.publish(write), sequence);
      applyPublication(c, view, sequence, write);
    }
    function measure(edits) {
      const root = commitment(inventory(view)),
        readTimes = [],
        copy = join(dir, "copy" + edits);
      for (let i = 0; i < 110; i++) {
        const start = performance.now(),
          v = db.pairedSnapshot(root, 60000);
        if (i >= 10) readTimes.push(performance.now() - start);
        assert.equal(v.unchanged, true);
      }
      const cold = db.pairedSnapshot(undefined, 60000);
      assert.equal(cold.snapshot.rows.length, 50);
      db.release(cold.snapshot.lease);
      const start = performance.now(),
        out = backupPaired(dir, copy),
        duration = performance.now() - start;
      assert.equal(out.files, 50);
      assert.equal(out.sequence, edits + 1);
      assert.equal(out.root, root);
      const restored = openVault(copy).openActive();
      try {
        assert.equal(restored.pairedSnapshot(root, 60000).unchanged, true);
      } finally {
        restored.close();
      }
      console.log(
        JSON.stringify({
          edits,
          files: out.files,
          bytes: statSync(join(copy, "vault.sqlite")).size,
          verifiedBackupMs: +duration.toFixed(1),
          unchangedMedianUs: +(
            readTimes.sort((a, b) => a - b)[50] * 1000
          ).toFixed(2),
        }),
      );
    }
    publish(slots.map((s, i) => entry(i, 0)));
    measure(0);
    for (let n = 1; n <= 500; n++) {
      publish([entry(n % 5 ? 5 + (n % 45) : Math.floor(n / 5) % 5, n)]);
      if (n === 100 || n === 500) measure(n);
    }
  } finally {
    db.close();
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
