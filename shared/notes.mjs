import * as Y from "yjs";
import { diffWordsWithSpace } from "diff";
import { digest, maxBytes } from "./files.mjs";

// A file ID has one origin. Device-local editor sessions always receive a
// fresh Yjs actor. Only the immutable original uses the reserved actor 1.
export const noteLimit = 256 * 1024;
export function plain(path, bytes) {
  if (
    !/\.md$/i.test(path) ||
    /\.excalidraw\.md$/i.test(path) ||
    bytes.length > noteLimit
  )
    return false;
  const s = bytes.toString("utf8");
  return (
    Buffer.from(s).equals(bytes) &&
    !/\0|^\uFEFF|\r(?!\n)|^excalidraw-plugin:|^```compressed-json/m.test(s) &&
    !(s.includes("\r\n") && /(^|[^\r])\n/.test(s))
  );
}
// Keep the original plain() contract for replaying existing Yjs archives.
// On new imports keep plugin-owned Kanban documents intact, including their
// serialized settings. A mention of the property in prose is ordinary text.
export function importable(path, bytes) {
  if (!plain(path, bytes)) return false;
  const text = textOf(bytes);
  const end = headerEnd(text);
  return end < 0 || !/^kanban-plugin[ \t]*:/m.test(text.slice(4, end));
}

function headerEnd(text) {
  if (!text.startsWith("---\n")) return -1;
  const close = /^---[ \t]*$/gm;
  close.lastIndex = 4;
  return close.exec(text)?.index ?? -1;
}

export const textOf = (bytes) =>
  bytes.toString("utf8").replaceAll("\r\n", "\n");
export const encodeText = (text, crlf) =>
  Buffer.from(crlf ? text.replaceAll("\n", "\r\n") : text);
function openDoc(state) {
  const doc = new Y.Doc();
  if (state) Y.applyUpdate(doc, state);
  return doc;
}
function finish(doc, crlf, effects = new Map()) {
  try {
    const text = doc.getText("body").toString();
    const bytes = encodeText(text, crlf);
    if (bytes.length > maxBytes) throw Error("Merged note too large");
    return { state: Y.encodeStateAsUpdate(doc), bytes, crlf, effects };
  } finally {
    doc.destroy();
  }
}
// A note's state as plain data, for a saved local snapshot.
export function packNote(note) {
  return {
    state: Buffer.from(note.state).toString("base64"),
    crlf: note.crlf,
    effects: [...note.effects].map(([key, effect]) => ({
      key,
      id: effect.id,
      erase: Buffer.from(effect.erase).toString("base64"),
      ...(effect.field && {
        field: {
          key: effect.field.key,
          valueOnly: effect.field.valueOnly,
          start: Y.relativePositionToJSON(effect.field.start),
        },
      }),
    })),
  };
}
export function unpackNote(data) {
  const effects = new Map();
  for (const effect of data.effects)
    effects.set(effect.key, {
      id: effect.id,
      erase: Buffer.from(effect.erase, "base64"),
      field: effect.field && {
        key: effect.field.key,
        valueOnly: effect.field.valueOnly,
        start: Y.createRelativePositionFromJSON(effect.field.start),
      },
    });
  return finish(
    openDoc(Buffer.from(data.state, "base64")),
    data.crlf === true,
    effects,
  );
}
export function initialNote(bytes) {
  const doc = openDoc();
  doc.clientID = 1;
  doc.getText("body").insert(0, textOf(bytes));
  return finish(doc, bytes.includes("\r\n"));
}

// A program writing a Markdown file gives us bytes, not editor transactions.
// Infer changes against that device's exact saved base, keeping untouched
// spans (and their Yjs identities) intact, including between disjoint edits.
export function spans(before, after) {
  if (before === after) return [];
  const parts = diffWordsWithSpace(before, after, { maxEditLength: 2048 });
  if (!parts || !parts.some((p) => !p.added && !p.removed && p.value.trim())) {
    return [{ from: 0, to: before.length, at: 0, value: after }];
  }
  const changes = [];
  let i = 0,
    j = 0,
    last;
  for (const p of parts) {
    if (!p.added && !p.removed) {
      i += p.value.length;
      j += p.value.length;
      last = undefined;
      continue;
    }
    if (!last) {
      last = { from: i, to: i, at: j, value: "" };
      changes.push(last);
    }
    if (p.removed) {
      i += p.value.length;
      last.to = i;
    }
    if (p.added) {
      last.value += p.value;
      j += p.value.length;
    }
  }
  return changes;
}
export function importChange(base, bytes) {
  const doc = openDoc(base.state);
  const body = doc.getText("body");
  const before = body.toString(),
    after = textOf(bytes);
  const vector = Y.encodeStateVector(doc);
  doc.transact(() => {
    for (const ch of spans(before, after).reverse()) {
      if (ch.to > ch.from) body.delete(ch.from, ch.to - ch.from);
      if (ch.value) body.insert(ch.from, ch.value);
    }
  });
  if (body.toString() !== after) throw Error("Invalid edit reconstruction");
  const patch = Y.encodeStateAsUpdate(doc, vector);
  doc.destroy();
  // Version the import policy so older histories replay with their original
  // range keys. Later patches can depend on the exact combined document.
  return { ...delta(patch, bytes, true), properties: 1 };
}

export function delta(update, bytes, imported = false) {
  return {
    patch: Buffer.from(update).toString("base64"),
    imported,
    crlf: bytes.includes("\r\n"),
    data: { hash: digest(bytes), size: bytes.length },
  };
}

// Capture exact replaced spans from Yjs transactions. Position counters in
// the old document and in the new one differ after an insertion/deletion.
function ranges(delta) {
  let from = 0,
    at = 0,
    span;
  const out = [];
  for (const change of delta) {
    if (change.retain) {
      from += change.retain;
      at += change.retain;
      span = undefined;
      continue;
    }
    if (!span) {
      span = { from, to: from, at, value: "" };
      out.push(span);
    }
    if (change.delete) {
      from += change.delete;
      span.to = from;
    }
    if (change.insert) {
      if (typeof change.insert !== "string")
        throw Error("Expected Markdown text");
      at += change.insert.length;
      span.value += change.insert;
    }
  }
  return out;
}

// Split complete, newly inserted top-level scalar properties into separate
// effects. Two offline writers may put the same new key at opposite ends of
// the header. Only the losing line should disappear, never an adjacent field.
// Leave nested, multiline, quoted-key and partial edits to the text engine.
function propertyEdits(base, edits) {
  const text = textOf(base.bytes);
  const end = headerEnd(text);
  if (end < 0) return edits;
  const scalar = /^([A-Za-z_][\w.-]*):(?:[ \t]*|[ \t]+[^\s|>&*!#][^\n]*)$/;
  const existing = new Set();
  for (const line of text.slice(4, end).split("\n")) {
    if (!line.trim()) continue;
    const match = scalar.exec(line);
    if (!match) return edits;
    existing.add(match[1]);
  }
  const result = [];
  for (const ch of edits) {
    if (
      ch.from === ch.to &&
      ch.from >= 4 &&
      ch.from < end &&
      text[ch.from] === "\n" &&
      ch.value &&
      !ch.value.includes("\n")
    ) {
      const line = text.slice(text.lastIndexOf("\n", ch.from - 1) + 1, ch.from);
      const blank = /^([A-Za-z_][\w.-]*):[ \t]*$/.exec(line);
      if (blank) {
        result.push({ ...ch, property: blank[1], valueOnly: true });
        continue;
      }
    }
    if (
      ch.from !== ch.to ||
      ch.from < 4 ||
      ch.from > end ||
      text[ch.from - 1] !== "\n" ||
      !ch.value.endsWith("\n")
    ) {
      result.push(ch);
      continue;
    }
    const fields = [];
    let at = ch.at;
    for (const line of ch.value.slice(0, -1).split("\n")) {
      const name = scalar.exec(line)?.[1];
      if (!name || existing.has(name)) return edits;
      existing.add(name);
      fields.push({ ...ch, property: name, at, value: line + "\n" });
      at += line.length + 1;
    }
    result.push(...fields);
  }
  return result;
}

export function applyChange(base, op) {
  const doc = openDoc(base.state);
  const body = doc.getText("body");
  let edits = [];
  body.observe((event) => {
    edits = ranges(event.delta);
  });
  Y.applyUpdate(doc, Buffer.from(op.patch, "base64"));
  const result = finish(doc, op.crlf, base.effects);
  if (
    result.bytes.length !== op.data.size ||
    digest(result.bytes) !== op.data.hash
  )
    throw Error("Note revision failed verification");
  // Live typing uses Yjs ordering. A pair of atomic replacements of the
  // same source range should yield one intact replacement. For imported
  // saves also collapse identical insertions from e.g. a formatter.
  if (op.imported && op.properties === 1) edits = propertyEdits(base, edits);
  const relevant = edits.filter(
    (ch) =>
      ch.value && (op.imported || (ch.to > ch.from && ch.value.length > 1)),
  );
  if (!relevant.length) return result;
  const basis = [op.parent, ...(op.others ?? [])].sort().join();
  result.effects = new Map(base.effects);
  // Keep just the Yjs delete set for each inserted run. Replaying it later
  // erases exactly those character IDs and never newer, unrelated typing.
  const clone = openDoc(result.state);
  for (const ch of relevant.reverse()) {
    const key = ch.property
      ? basis + ":property:" + ch.property
      : [
          basis,
          ch.from,
          ch.to,
          ch.from === ch.to ? digest(Buffer.from(ch.value)) : "",
        ].join(":");
    const field = ch.property && {
      key: ch.property,
      valueOnly: !!ch.valueOnly,
      start: Y.createRelativePositionFromTypeIndex(
        clone.getText("body"),
        ch.at,
        ch.valueOnly ? -1 : 0,
      ),
    };
    let erase;
    clone.once("update", (change) => {
      erase = change;
    });
    clone.getText("body").delete(ch.at, ch.value.length);
    if (!erase) throw Error("Missing replacement history");
    result.effects.set(key, { id: op.id, erase, field });
  }
  clone.destroy();
  return result;
}

// A later save can replace the value of a newly inserted property before
// its author reconnects. Resolve its anchored range inside that branch alone.
// Deleting just the original characters would leave detached value text.
function fieldErase(item, effect) {
  const { field, erase } = effect;
  const branch = openDoc(item.state);
  try {
    const at = Y.createAbsolutePositionFromRelativePosition(
      field.start,
      branch,
    )?.index;
    if (at === undefined) return erase;
    const body = branch.getText("body");
    const text = body.toString();
    const start = text.lastIndexOf("\n", at - 1) + 1;
    const end = text.indexOf("\n", at);
    if (
      start < 4 ||
      end < at ||
      end >= headerEnd(text) ||
      !text.startsWith(field.key + ":", start) ||
      (field.valueOnly ? at < start + field.key.length + 1 : at !== start)
    )
      return erase;
    let update;
    branch.once("update", (u) => (update = u));
    body.delete(at, end - at + (field.valueOnly ? 0 : 1));
    return update ?? erase;
  } finally {
    branch.destroy();
  }
}

// Decide winners before erasing anything. Several heads can descend from
// one losing field insertion, each with different later value characters.
export function joinNotes(notes) {
  if (notes.length === 1) return notes[0];
  const doc = openDoc(),
    effects = new Map();
  for (const item of notes) Y.applyUpdate(doc, item.state);
  for (const item of notes) {
    for (const [key, current] of item.effects) {
      const prior = effects.get(key);
      if (!prior || current.id < prior.id) effects.set(key, current);
    }
  }
  for (const item of notes) {
    for (const [key, current] of item.effects) {
      if (effects.get(key).id === current.id) continue;
      Y.applyUpdate(
        doc,
        current.field ? fieldErase(item, current) : current.erase,
      );
    }
  }
  return finish(doc, notes[0].crlf, effects);
}
