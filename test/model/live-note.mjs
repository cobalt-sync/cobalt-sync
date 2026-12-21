// Standalone experiment for a live note referenced by a current-state file.
// LF Markdown only. The head selects one generation and its exact state.
import * as Y from "yjs";
import { initialNote } from "../../shared/notes.mjs";
import { id } from "../../shared/wire.mjs";

export function seed(text) {
  return {
    generation: id(),
    state: initialNote(Buffer.from(text)).state,
    text,
  };
}

function withDocument(note, run) {
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, note.state);
    const body = doc.getText("body");
    if (body.toString() !== note.text) throw Error("Inconsistent live state");
    return run(doc, body);
  } finally {
    doc.destroy();
  }
}

export function type(note, change) {
  return withDocument(note, (doc, body) => {
    const before = Y.encodeStateVector(doc);
    doc.transact(() => change(body));
    return {
      generation: note.generation,
      patch: Y.encodeStateAsUpdate(doc, before),
      base: note.text,
      local: body.toString(),
    };
  });
}

// A stale edit stays with its author for three-way merge or a sibling.
// Never mix Yjs identities across generations, even if the text matches.
export function integrate(note, edit) {
  if (edit.generation !== note.generation) return;
  return withDocument(note, (doc, body) => {
    Y.applyUpdate(doc, edit.patch);
    if (doc.store.pendingStructs || doc.store.pendingDs) return;
    const text = body.toString();
    const state = Y.encodeStateAsUpdate(doc);
    if (state.byteLength > 4096 + 4 * Buffer.byteLength(text))
      return seed(text);
    return { generation: note.generation, state, text };
  });
}
