// The encrypted head is the only commit point. Large installations keep
// an immutable encrypted baseline and at most 256 replacements in the head.
// A repeated edit of a single note occupies one replacement regardless of age.
import { decrypt, encrypt, hkdf, randomBytes } from "./crypto.mjs";
import { id, validId } from "./wire.mjs";
import { fold } from "./files.mjs";
import { check, json } from "./current-wire.mjs";

const limit = 256;
const pageSize = 192;
// AdapterStore treats numbered index records as cold. Only the encrypted
// head contains the page boundaries. Adjacent generations use opposite slots.
const pageName = (file, page) =>
  "index/" + String(page * 2 + file).padStart(12, "0") + ".json";
const record = (ref, page) =>
  !ref
    ? keyName
    : page === undefined
      ? baseName(ref.file)
      : pageName(ref.file, page);

const baseName = (file) => "projection-" + file + ".json";
const keyName = "projection.json";
export const encode = (bytes) => bytes.toBase64?.() ?? bytes.toString("base64");
export const decode = (text) =>
  Uint8Array.fromBase64
    ? Buffer.from(Uint8Array.fromBase64(text).buffer)
    : Buffer.from(text, "base64");

// The first byte says whether the rest is compressed. Phones too old for the
// built-in compression keep plain bytes.
const through = async (bytes, stream) =>
  Buffer.from(
    await new Response(
      new Blob([bytes]).stream().pipeThrough(stream),
    ).arrayBuffer(),
  );
async function zip(bytes) {
  try {
    const small = await through(bytes, new CompressionStream("deflate"));
    return Buffer.concat([Buffer.from([1]), small]);
  } catch {
    return Buffer.concat([Buffer.from([0]), bytes]);
  }
}
const unzip = (data) =>
  data[0]
    ? through(data.subarray(1), new DecompressionStream("deflate"))
    : data.subarray(1);

export function journal(c, store, subtle) {
  const context = [
    "cobalt/current/1/projection",
    c.space,
    c.epoch ?? 0,
    c.device,
  ];
  // Keep the original journal encoding and authentication data. Where
  // available, move whole-journal AES-GCM off the editor's main thread.
  const names = (ref, page) =>
    !ref
      ? context
      : page === undefined
        ? [...context, "base", ref.file, ref.token]
        : [...context, "page", ref.file, ref.token, page];
  async function transform(action, salt, iv, bytes, name) {
    const aad = json(name);
    const key = hkdf(decode(c.secret), salt, aad, 32);
    try {
      if (!subtle)
        return (action === "decrypt" ? decrypt : encrypt)(key, iv, aad, bytes);
      const native = await subtle.importKey("raw", key, "AES-GCM", false, [
        action,
      ]);
      return Buffer.from(
        await subtle[action](
          { name: "AES-GCM", iv, additionalData: aad },
          native,
          bytes,
        ),
      );
    } finally {
      key.fill(0);
    }
  }
  async function open(name, text) {
    const { salt, iv, box } = JSON.parse(text);
    return transform("decrypt", decode(salt), decode(iv), decode(box), name);
  }
  async function seal(name, bytes) {
    const salt = randomBytes(24),
      iv = randomBytes(12);
    const box = await transform("encrypt", salt, iv, bytes, name);
    return JSON.stringify({
      salt: encode(salt),
      iv: encode(iv),
      box: encode(box),
    });
  }
  async function read(ref, page) {
    const key = record(ref, page);
    const plain = await open(
      names(ref, page),
      page !== undefined && store.fetch
        ? await store.fetch(key)
        : store.read(key),
    );
    return JSON.parse(new TextDecoder().decode(plain));
  }
  async function write(value, ref, page) {
    const key = record(ref, page);
    const plain = new TextEncoder().encode(JSON.stringify(value));
    const text = await seal(names(ref, page), plain);
    if (page !== undefined && store.writeCold && !store.has(key))
      await store.writeCold(key, text);
    else {
      await store.write(key, text);
      if (page !== undefined) store.unpin?.(key);
    }
  }
  let base, baseline, lastRows, lastEdits;
  async function writeBase(ref, rows) {
    if (rows.length <= 512) return write(rows, ref);
    const sorted = rows.map(([, row], index) => [fold(row.path), index]);
    sorted.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    ref.bounds = [];
    ref.count = rows.length;
    for (let i = 0; i < sorted.length; i += pageSize) {
      const slice = sorted.slice(i, i + pageSize);
      await write(
        slice.map(([, n]) => [n, rows[n]]),
        ref,
        ref.bounds.length,
      );
      ref.bounds.push(slice.at(-1)[0]);
    }
  }
  async function retire(ref) {
    if (!ref.bounds) return store.remove(baseName(ref.file));
    for (let i = 0; i < ref.bounds.length; i++)
      await store.remove(pageName(ref.file, i));
  }
  function pageFor(name) {
    let lo = 0,
      hi = base.bounds.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (base.bounds[mid] < name) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
  async function lookup(paths) {
    const wanted = new Set(Array.from(paths, fold));
    const matches = new Map(),
      overridden = new Set();
    for (const [offset, entry] of lastEdits) {
      overridden.add(offset);
      const name = fold(entry[1].path);
      if (wanted.has(name)) matches.set(name, entry);
    }
    const pages = new Set();
    for (const path of wanted) if (!matches.has(path)) pages.add(pageFor(path));
    for (const number of pages) {
      if (number >= base.bounds.length) continue;
      for (const [offset, entry] of await read(base, number)) {
        if (overridden.has(offset)) continue;
        const name = fold(entry[1].path);
        if (wanted.has(name)) matches.set(name, entry);
      }
    }
    return matches;
  }
  async function materialize(yieldWork) {
    if (lastRows) return lastRows;
    if (base.bounds) {
      const rows = new Array(base.count);
      for (let i = 0; i < base.bounds.length; i += 4) {
        const group = await Promise.allSettled(
          base.bounds.slice(i, i + 4).map((_, j) => read(base, i + j)),
        );
        const failed = group.find((result) => result.status === "rejected");
        if (failed) throw failed.reason;
        for (const page of group)
          for (const [offset, entry] of page.value) {
            check(
              Number.isSafeInteger(offset) &&
                offset >= 0 &&
                offset < rows.length &&
                !rows[offset],
            );
            rows[offset] = entry;
          }
        if (yieldWork) await yieldWork();
      }
      check(!rows.includes(undefined), "Incomplete local index");
      baseline = rows;
    } else baseline = await read(base);
    const rows = baseline.slice();
    for (const [offset, entry] of lastEdits) {
      check(
        Number.isSafeInteger(offset) && offset >= 0 && offset <= rows.length,
      );
      rows[offset] = entry;
    }
    lastRows = rows;
    return rows;
  }
  // Each note as it was last synced, one sealed file per note. A later merge
  // starts from it. Only the journal decides which of them still count.
  const copyName = (version) => "notes/" + version.slice(0, 48) + ".json";
  const copyFor = (version) => [...context, "note", version];
  return {
    hasCopy: (version) => store.has(copyName(version)),
    async keepCopy(version, bytes) {
      const name = copyName(version);
      if (store.has(name)) return;
      const text = await seal(copyFor(version), await zip(bytes));
      if (store.has(name)) return;
      await (store.writeCold ?? store.write).call(store, name, text);
    },
    async readCopy(version) {
      const name = copyName(version);
      if (!store.has(name)) return;
      const text = store.fetch ? await store.fetch(name) : store.read(name);
      return unzip(await open(copyFor(version), text));
    },
    async pruneCopies(versions) {
      const keep = new Set(Array.from(versions, copyName));
      for (const name of store.list("notes"))
        if (!keep.has("notes/" + name)) await store.remove("notes/" + name);
    },
    materialize,
    lookup,
    get count() {
      return Math.max(base.count, ...lastEdits.map(([i]) => i + 1));
    },
    async load({ lazy = false } = {}) {
      if (!store.has(keyName))
        return { counter: 0, sequence: 0, names: 0, rows: [], held: [] };
      const { base: ref, edits, ...state } = await read();
      if (!ref) return state;
      check((ref.file === 0 || ref.file === 1) && validId(ref.token));
      check(Array.isArray(edits) && edits.length <= limit);
      base = ref;
      lastEdits = edits;
      if (ref.bounds) {
        check(
          Array.isArray(ref.bounds) &&
            Number.isSafeInteger(ref.count) &&
            ref.count > 0 &&
            ref.bounds.length === Math.ceil(ref.count / pageSize),
        );
        if (lazy && state.confirmedBy && !state.pending && !state.held.length)
          return state;
      }
      return { ...state, rows: await materialize() };
    },
    async save(next) {
      const { rows, ...head } = next;
      if (!base && rows.length <= limit) return write(next);

      // Projection rows are immutable. Reconciliation preserves existing
      // positions and appends new rows. A reorder also works as replacements.
      let edits = lastEdits;
      if (rows !== lastRows) {
        edits = [];
        if (base)
          for (let i = 0; i < rows.length && edits.length <= limit; i++) {
            const old = baseline[i];
            if (!old || old[0] !== rows[i][0] || old[1] !== rows[i][1])
              edits.push([i, rows[i]]);
          }
      }
      if (
        !base ||
        rows.length < baseline.length ||
        edits.length > limit ||
        (!base.bounds && rows.length > 512)
      ) {
        // Write only to the inactive slot. If either write is interrupted
        // the old head still names its intact, separately authenticated base.
        const previous = base;
        const ref = { file: previous?.file === 0 ? 1 : 0, token: id() };
        await writeBase(ref, rows);
        edits = [];
        await write({ ...head, base: ref, edits });
        base = ref;
        baseline = rows;
        if (previous) await retire(previous);
      } else {
        await write({ ...head, base, edits });
      }
      lastRows = rows;
      lastEdits = edits;
    },
  };
}
