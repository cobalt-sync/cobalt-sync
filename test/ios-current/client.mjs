import { compareVerification } from "./verify.mjs";
import { idleChecks } from "../../plugin/current-idle.ts";
import { ObsidianDisk } from "../../plugin/io.ts";
import { AdapterStore } from "../../plugin/adapter-store.ts";
import { idleBudget, sliceSize } from "../../shared/current-sweep.mjs";
import { currentReplica } from "../../shared/current-replica.mjs";
import {
  IndexedFiles,
  applyPublication,
  authorSource,
  prepareBatch,
} from "../../shared/current-client.mjs";
import { packPage } from "../../shared/current-pages.mjs";
import { authenticateCurrent } from "../../shared/current-socket.mjs";
import { hash, stamp } from "../../shared/current-wire.mjs";
import { id } from "../../shared/wire.mjs";
import { TFile } from "obsidian";

let calls = {};
const call = (op, path = "", value = "") => {
  calls[op] = (calls[op] ?? 0) + 1;
  return window.webkit.messageHandlers.disk.postMessage({ op, path, value });
};
const bytes = (buffer) => Buffer.from(buffer).toString("base64");
const adapter = {
  exists: (path) => call("exists", path),
  stat: (path) => call("stat", path),
  mkdir: (path) => call("mkdir", path),
  list: (path) => call("list", path),
  read: (path) => call("read", path),
  write: (path, text) => call("write", path, text),
  remove: (path) => call("remove", path),
  rename: (path, to) => call("rename", path, to),
  readBinary: async (path) =>
    Uint8Array.from(Buffer.from(await call("binary", path), "base64")).buffer,
};
const known = new Map();
const vault = {
  adapter,
  getAbstractFileByPath: (path) => known.get(path),
  createFolder: adapter.mkdir,
  async createBinary(path, data) {
    await call("create", path, bytes(data));
    known.set(path, new TFile(path));
  },
  modifyBinary: (file, data) => call("replace", file.path, bytes(data)),
};
const check = (ok, why) => {
  if (!ok) throw Error(why);
};
async function wifi({ host, port, count, path, text }, client) {
  const disk = new ObsidianDisk({ vault }, ".obsidian");
  const connect = () =>
    authenticateCurrent(
      new WebSocket("ws://" + host + ":" + port + "/current"),
      client,
      () => {},
      () => {},
    );
  const open = async (remote) =>
    currentReplica(client, {
      remote,
      disk,
      store: await AdapterStore.load(adapter, ".obsidian"),
    });
  let link = await connect();
  try {
    const begin = performance.now();
    const first = await (await open(link)).sync();
    const joinMs = Math.round(performance.now() - begin);
    check(
      first.writes === count && (await disk.read(path)).toString() === text,
      "LAN join mismatch",
    );
    link.close();
    const local = "Edited offline on phone";
    await call("replace", path, bytes(Buffer.from(local)));
    const started = performance.now();
    link = await connect();
    const reopened = await open(link);
    const saved = await reopened.start(new Set([path]));
    const reconnectAndSaveMs = Math.round(performance.now() - started);
    check(
      saved.published === 1 && !saved.review.length,
      "Offline upload failed",
    );
    const audited = await reopened.audit();
    check(
      !audited.review.length && !audited.writes && !audited.published,
      "Unstable reconnect",
    );
    const samples = [];
    for (let i = 0; i < 5; i++) {
      const start = performance.now();
      const confirmed = await (await open(link)).start(new Set([path]));
      samples.push(Math.round(performance.now() - start));
      check(
        confirmed.checking && !confirmed.writes && !confirmed.published,
        "Unexpected LAN update",
      );
    }
    return {
      localNetwork: true,
      count,
      joinMs,
      reconnectAndSaveMs,
      offlineUpload: true,
      startMs: samples,
    };
  } finally {
    link.close();
  }
}

// Restart the replica from the actual on-disk head between slices. Exclude
// the plugin's scheduling delays to measure active work separately.
async function rollingAudit({ dir, client, disk, remote, path, count }) {
  const budgeted = window.fixture.rolling === "budgeted";
  const seen = new Set();
  const matches = disk.matches.bind(disk);
  const restarts = [],
    regularMs = [];
  let active,
    replica,
    slices = 0,
    processingMs = 0,
    firstSliceMs,
    totalBytes = 0,
    maxSliceBytes = 0,
    oversized = 0;
  disk.matches = async (name, digest) => {
    if (!active) {
      check(!seen.has(name), "Repeated a completed file");
      seen.add(name);
    }
    return matches(name, digest);
  };
  const first = performance.now();
  while (seen.size < count) {
    if (slices < 3 || (restarts.length === 3 && seen.size >= count / 2)) {
      active = true;
      calls = {};
      const started = performance.now();
      replica = await currentReplica(client, {
        disk,
        remote,
        store: await AdapterStore.load(adapter, dir + "/projection"),
        yieldWork: idleChecks(() => false),
        sweepBudget: budgeted ? idleBudget : undefined,
      });
      const initial = await replica.start(new Set([path]));
      check(
        initial.checking && calls.binary === 1 && calls.read === 2,
        "Reopen expanded beyond the active file",
      );
      restarts.push({
        after: seen.size,
        ms: Math.round(performance.now() - started),
      });
      active = false;
    }
    const before = seen.size;
    calls = {};
    const started = performance.now();
    const result = await replica.sweep();
    const ms = Math.round(performance.now() - started);
    processingMs += ms;
    if (!slices) firstSliceMs = ms;
    if (result.checking && restarts.at(-1).after !== before) regularMs.push(ms);
    slices++;
    const checked = seen.size - before;
    totalBytes += calls.readBytes;
    maxSliceBytes = Math.max(maxSliceBytes, calls.readBytes);
    if (budgeted && calls.readBytes > idleBudget.maxBytes) {
      check(checked === 1, "Read past the byte budget");
      oversized++;
    }
    check(
      checked > 0 &&
        checked <= sliceSize &&
        (budgeted || checked === Math.min(sliceSize, count - before)) &&
        calls.binary === checked,
      "Unexpected slice size",
    );
    check(
      result.checking === seen.size < count &&
        !result.more &&
        !result.review.length &&
        !result.writes &&
        !result.published,
      "Sweep ended early",
    );
    if (result.checking)
      check(
        result.remaining === count - seen.size &&
          !calls.list &&
          calls.write === 1,
        "Unexpected checkpoint",
      );
    else check(calls.list > 0, "Missing directory check");
    if (slices === 1 || slices % 100 === 0)
      await call(
        "progress",
        "",
        JSON.stringify({ slices, seen: seen.size, ms }),
      );
  }
  regularMs.sort((a, b) => a - b);
  return {
    count,
    distinct: seen.size,
    totalBytes,
    maxSliceBytes,
    ...(budgeted && {
      budget: idleBudget,
      oversized,
      regularOverTarget: regularMs.filter((ms) => ms > idleBudget.maxMs).length,
    }),
    regularSlices: regularMs.length,
    medianSliceMs: regularMs[Math.floor(regularMs.length / 2)],
    p95SliceMs: regularMs[Math.ceil(0.95 * regularMs.length) - 1],
    slices,
    restarts,
    firstSliceMs,
    processingMs,
    elapsedMs: Math.round(performance.now() - first),
  };
}

// Use the real encrypted journal from the decade run. The optional full
// fixture also measures a byte check against every individual iOS file.
async function stagedIndex() {
  const report = [];
  for (const dir of (await adapter.list("payload")).folders.sort()) {
    const { owner, client, path, root, count, stageVault } = JSON.parse(
      await adapter.read(dir + "/fixture.json"),
    );
    const remote = {
      snapshot(challenge, known) {
        check(known === root, "Unexpected saved root");
        return {
          unchanged: true,
          proof: stamp(owner, "author", [challenge, root]),
        };
      },
    };
    const prefix = dir + "/vault/";
    const absolute = (name) => {
      if (stageVault) return prefix + name;
      check(name === path, "Unrelated read");
      return dir + "/active.md";
    };
    const scoped = {
      stat: (name) => adapter.stat(absolute(name)),
      async readBinary(name) {
        const data = await adapter.readBinary(absolute(name));
        calls.readBytes = (calls.readBytes ?? 0) + data.byteLength;
        return data;
      },
      async list(name) {
        const listing = await adapter.list(
          name === "/" ? dir + "/vault" : absolute(name),
        );
        const relative = (entry) => entry.slice(prefix.length);
        return {
          files: listing.files.map(relative),
          folders: listing.folders.map(relative),
        };
      },
    };
    const disk = new ObsidianDisk({ vault: { adapter: scoped } }, ".obsidian");
    if (window.fixture.rolling) {
      check(stageVault, "Expected a full vault");
      report.push(
        await rollingAudit({ dir, client, disk, remote, path, count }),
      );
      continue;
    }
    if (window.fixture.compare) {
      check(stageVault && count >= 50000, "Expected a complete staged vault");
      report.push(
        await compareVerification({
          samplesOnly: window.fixture.compare === "samples",
          disk,
          absolute,
          call,
          client,
          remote,
          path,
          count,
          openStore: () => AdapterStore.load(adapter, dir + "/projection"),
        }),
      );
      continue;
    }
    let replica;
    const samples = [];
    for (let i = 0; i < 9; i++) {
      calls = {};
      const start = performance.now();
      const store = await AdapterStore.load(adapter, dir + "/projection");
      replica = await currentReplica(client, {
        store,
        disk,
        remote,
        yieldWork: idleChecks(() => false),
      });
      const result = await replica.start(new Set([path]));
      samples.push(Math.round(performance.now() - start));
      check(
        result.checking &&
          result.files === count &&
          !result.published &&
          !result.writes &&
          !result.review.length &&
          calls.read === 2 &&
          calls.binary === 1,
        "Startup read extra files",
      );
    }
    const sample = { count, startMs: samples, calls: { ...calls } };
    if (stageVault) {
      await call("progress", "", JSON.stringify({ count, startMs: samples }));
      calls = {};
      const start = performance.now();
      const checked = await replica.audit();
      sample.auditMs = Math.round(performance.now() - start);
      sample.audited = calls.binary;
      await call(
        "progress",
        "",
        JSON.stringify({
          count,
          audited: sample.audited,
          auditMs: sample.auditMs,
        }),
      );
      check(
        !checked.checking &&
          !checked.published &&
          !checked.writes &&
          !checked.review.length &&
          !checked.more &&
          calls.binary === count,
        "Incomplete device audit",
      );
    }
    report.push(sample);
  }
  check(report.length > 0, "No test vaults");
  if (window.fixture.rolling) return { rolling: report };
  if (window.fixture.compare) return { comparisons: report };
  return { activeNoteOnly: report.every((s) => !s.audited), report };
}
async function main() {
  const { owner, client, files, network, staged } = window.fixture;
  if (network) return wifi(network, client);
  if (staged) return stagedIndex();
  const view = { sequence: 0, names: 0, files: new IndexedFiles() };
  const objects = new Map(),
    receipts = new Map();
  const slots = files.map(() => id());
  let observe;
  let counter = 0,
    reads = 0,
    pages = 0,
    bodies = 0;
  const remote = {
    snapshot: authorSource(owner, view),
    release() {},
    read(items) {
      const result = packPage((_, key) => objects.get(key), items);
      pages++;
      let item = 0;
      for (
        let pos = 0;
        pos < result.length;
        pos += 4 + result.readUInt32BE(pos)
      ) {
        if (items[item++][0] === "body") bodies++;
        reads++;
      }
      return result;
    },
    publish(write) {
      const key = hash(write.packet);
      if (receipts.has(key)) return receipts.get(key);
      applyPublication(owner, view, view.sequence + 1, write);
      observe?.();
      receipts.set(key, view.sequence);
      objects.set(key, write.packet);
      for (const b of write.bodies) objects.set(hash(b), b);
      return view.sequence;
    },
  };
  const write = (changes) =>
    remote.publish(prepareBatch(owner, ++counter, view, changes));
  for (let i = 0; i < files.length; i += 64) {
    write(
      files.slice(i, i + 64).map((file, j) => ({
        slot: slots[i + j],
        value: file.bytes
          ? { path: file.path, bytes: Buffer.from(file.bytes, "base64") }
          : file,
      })),
    );
  }
  const revision = (i) => ({
    slot: slots[0],
    value: { path: files[0].path, text: "Revision " + i },
  });
  for (let i = 0; i < 100; i++) write([revision(i)]);
  const disk = new ObsidianDisk({ vault }, ".obsidian");
  const open = async () =>
    currentReplica(client, {
      remote,
      disk,
      store: await AdapterStore.load(adapter, ".obsidian"),
    });
  const replica = await open();
  const start = performance.now();
  const joined = await replica.sync();
  const joinMs = Math.round(performance.now() - start);
  check(
    joined.writes === files.length &&
      !joined.review.length &&
      reads === files.length,
    "Unexpected initial transfer",
  );
  const initialPages = pages;
  for (const file of view.files.values()) {
    const loaded = await disk.read(file.path);
    check(
      loaded && loaded.equals(file.bytes ?? Buffer.from(file.text)),
      "File content mismatch",
    );
  }
  write([revision(100)]);
  reads = 0;
  const begin = performance.now();
  const delta = await replica.sync(new Set());
  const refreshMs = Math.round(performance.now() - begin);
  check(
    delta.writes === 1 &&
      reads === 1 &&
      (await disk.read(files[0].path)).toString() === "Revision 100",
    "Incremental sync failed",
  );
  const local = "Written on iPhone";
  await call("replace", files[0].path, bytes(Buffer.from(local)));
  const saved = await replica.sync(new Set([files[0].path]));
  check(
    saved.published === 1 && view.files.get(slots[0]).text === local,
    "Upload failed",
  );
  async function restart(changed) {
    bodies = 0;
    calls = {};
    const reopenStart = performance.now();
    const reopened = await open();
    const loadMs = Math.round(performance.now() - reopenStart);
    const first = await reopened.start(new Set([files[0].path]));
    const firstMs = Math.round(performance.now() - reopenStart);
    const firstCalls = { ...calls };
    check(
      first.checking &&
        first.writes === Number(changed) &&
        !first.published &&
        !first.review.length,
      "Unexpected priority pass",
    );
    if (!changed)
      check(
        firstCalls.binary === 1 && !firstCalls.write,
        "Read past active note",
      );
    const result = await reopened.audit();
    const reopenCalls = { ...calls };
    const reopenMs = Math.round(performance.now() - reopenStart);
    check(bodies === Number(changed), "Unexpected restart transfer");
    check(
      !result.checking &&
        !result.writes &&
        !result.published &&
        !result.review.length &&
        reopenCalls.binary >= files.length &&
        (changed || !reopenCalls.write),
      "Incomplete restart audit",
    );
    return {
      loadMs,
      firstMs,
      firstCalls,
      reopenCalls,
      reopenMs,
      reopenBodies: bodies,
    };
  }
  const unchanged = [];
  for (let i = 0; i < 3; i++) unchanged.push(await restart(false));
  write([revision(101)]);
  const changed = await restart(true);
  check(
    (await disk.read(files[0].path)).toString() === "Revision 101",
    "Stale active note",
  );
  // Inject an editor save as the 64th comparison completes. Measure
  // until the other party actually observes the new bytes.
  async function saveDuringAudit(run) {
    const path = files[0].path;
    const client = await open();
    await client.start(new Set([path]));
    const matches = disk.matches.bind(disk);
    const text = "Saved during audit " + run;
    let compared = 0,
      injected,
      dirty,
      deliveredMs,
      atDelivery;
    disk.matches = async (...args) => {
      const same = await matches(...args);
      if (++compared === 64) {
        await call("replace", path, bytes(Buffer.from(text)));
        injected = performance.now();
        dirty = new Set([path]);
      }
      return same;
    };
    observe = () => {
      if (view.files.get(slots[0]).text === text && deliveredMs === undefined) {
        deliveredMs = Math.round(performance.now() - injected);
        atDelivery = compared;
      }
    };
    const take = () => {
      const paths = dirty;
      dirty = undefined;
      return paths;
    };
    const begin = performance.now();
    try {
      const result = await client.audit(take);
      check(
        !result.review.length &&
          !result.checking &&
          compared >= files.length &&
          atDelivery < files.length &&
          deliveredMs !== undefined &&
          view.files.get(slots[0]).text === text,
        "Save missing after audit",
      );
      return {
        deliveredMs,
        atDelivery,
        compared,
        totalMs: Math.round(performance.now() - begin),
      };
    } finally {
      observe = undefined;
      disk.matches = matches;
    }
  }
  const saves = [];
  for (let i = 0; i < 3; i++) saves.push(await saveDuringAudit(i));
  const journal = await adapter.read(".obsidian/projection.json");
  check(
    !journal.includes(local) && !journal.includes(files[0].path),
    "Journal contains plaintext",
  );
  return {
    files: files.length,
    images: files.filter((f) => f.bytes).length,
    priorEdits: 100,
    joinMs,
    initialPages,
    refreshMs,
    refreshBodies: 1,
    byteChecks: files.length,
    restart: true,
    saves,
    nativeJournal: !!globalThis.crypto?.subtle,
    unchanged,
    changed,
    upload: true,
  };
}

main()
  .then((report) => call("done", "", JSON.stringify(report)))
  .catch((e) =>
    call("failure", "", String(e) + " " + String(e.stack).slice(0, 350)),
  );
