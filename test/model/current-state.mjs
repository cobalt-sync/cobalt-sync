// Executable design model, synthetic plaintext only. A trusted pin stands in
// for a verified signed head. Only the current tree is retained by the relay.
import { digest, fold, supported } from "../../shared/files.mjs";
import { importable } from "../../shared/notes.mjs";
import { changes } from "../../shared/line-merge.mjs";

function block(data, children = {}) {
  const refs = Object.fromEntries(
    Object.entries(children).map(([key, child]) => [key, child.id]),
  );
  const text = JSON.stringify([data, refs]);
  return { id: digest(text), text, data, children };
}

function revision(row) {
  return row ? digest(JSON.stringify([row.name, row.version])) : null;
}

export class Relay {
  head = block({ sequence: 0, names: 0, receipts: {} });

  // The server applies the conditional change to its latest tree. Even
  // different files on the same page may be edited from the same snapshot.
  publish({ author, counter, token, source, expected, names, id, result }) {
    const root = this.head;
    const last = root.data.receipts[author];
    if (last?.token === token) return true;
    if (counter !== (last?.counter ?? 0) + 1)
      throw Error("Check author counter");
    if (names !== null && names !== root.data.names) return false;
    if (revision(file(root, source)) !== expected) return false;
    if (source !== id && file(root, id)) return false;
    this.head = block(
      {
        sequence: root.data.sequence + 1,
        names: root.data.names + Number(names !== null),
        receipts: { ...root.data.receipts, [author]: { counter, token, id } },
      },
      update(root, id, result),
    );
    return true;
  }
}

// Copy only the reachable graph into a fresh store. No previous root,
// history index, receipt log or author state is available to the reader.
export function exportSnapshot(root, objects = new Map()) {
  if (!objects.has(root.id)) {
    objects.set(root.id, root.text);
    for (const child of Object.values(root.children))
      exportSnapshot(child, objects);
  }
  return objects;
}

export function download(pin, get, previous) {
  function load(id, prior) {
    if (prior?.id === id) return prior;
    const text = get(id);
    if (typeof text !== "string" || digest(text) !== id)
      throw Error("Missing or corrupt object");
    const [data, refs] = JSON.parse(text);
    const children = Object.fromEntries(
      Object.entries(refs).map(([key, ref]) => [
        key,
        load(ref, prior?.children[key]),
      ]),
    );
    return { id, text, data, children };
  }
  return load(pin, previous);
}

// Two levels of 16-way directories. Editing one file replaces its body,
// one metadata page, one directory and the head. Empty branches disappear.
export function files(root) {
  const out = new Map();
  for (const dir of Object.values(root.children))
    for (const page of Object.values(dir.children))
      for (const [id, row] of Object.entries(page.data))
        out.set(id, { id, ...row, text: page.children[id].data });
  return out;
}

function file(root, id) {
  const page = root.children[id[0]]?.children[id[1]];
  const row = page?.data[id];
  if (row) return { id, ...row, text: page.children[id].data };
}

// Without a device journal there is no evidence of ancestry. A local-only
// file might be new, removed, renamed or a stale copy of a reused path.
export function firstSync(root, local) {
  const remote = new Map(
    [...files(root).values()].map((row) => [row.path, row.text]),
  );
  const review = [],
    matches = [];
  for (const [path, text] of local) {
    if (!supported(path)) throw Error("Review unsafe path");
    if (remote.get(path) === text) matches.push(path);
    else review.push(path);
  }
  // A nonempty review holds the entire plan until the user decides.
  return {
    review,
    matches,
    downloads: [...remote.keys()].filter((p) => !local.has(p)),
  };
}

function replace(children, key, child) {
  const next = { ...children };
  if (child) next[key] = child;
  else delete next[key];
  return next;
}

function update(root, id, value) {
  const dir = root.children[id[0]];
  const page = dir?.children[id[1]];
  let row, body;
  if (value) {
    row = { path: value.path, name: value.name, version: value.version };
    body = block(value.text);
  }
  const rows = replace(page?.data, id, row);
  const bodies = replace(page?.children, id, body);
  const pages = replace(
    dir?.children,
    id[1],
    Object.keys(rows).length ? block(rows, bodies) : null,
  );
  return replace(
    root.children,
    id[0],
    Object.keys(pages).length ? block(null, pages) : null,
  );
}

// A durable intent freezes the observed file and the user's result. Keep
// exactly one in flight per author, even if more drafts arrive meanwhile.
export function intent(root, author, kind, id, value) {
  const counter = (root.data.receipts[author]?.counter ?? 0) + 1;
  const base = kind === "create" ? null : file(root, id);
  if (base === undefined) throw Error("Missing local base");
  return { author, counter, kind, base, value };
}

function available(root, path, except, token, copy = false) {
  const taken = [...files(root).values()]
    .filter((row) => row.id !== except)
    .map((row) => fold(row.path));
  for (let i = copy ? 1 : 0; ; i++) {
    const suffix =
      " (conflict " + token.slice(0, 8) + (i > 1 ? "-" + i : "") + ")";
    const name = i ? path.replace(/(\.[^.]+)$/, suffix + "$1") : path;
    if (!supported(name)) throw Error("Review unsafe path");
    const key = fold(name);
    if (taken.some((p) => key.startsWith(p + "/")))
      throw Error("Review blocked folder");
    if (!taken.some((p) => p === key || p.startsWith(key + "/"))) return name;
  }
}

// Deliberately narrow example merge. Only independent substitutions on
// separate lines of plain Markdown are eligible. Other races keep both.
function combine(base, current, local) {
  if (current.text === local || base.text === local) return current.text;
  if (current.text === base.text) return local;
  if (
    ![base, current, { ...current, text: local }].every(
      ({ path, text }) =>
        importable(path, Buffer.from(text)) &&
        !/\r|^---$|^```|^~~~|\|/m.test(text),
    )
  )
    return;
  const lines = base.text.split("\n");
  const edits = [current.text, local]
    .flatMap((body) => changes(lines, { body }, (s) => s.split("\n")))
    .sort((a, b) => a.from - b.from);
  if (
    edits.some(
      (e, i) =>
        e.to - e.from !== e.lines.length || (i && edits[i - 1].to > e.from),
    )
  )
    return;
  for (const e of edits) lines.splice(e.from, e.lines.length, ...e.lines);
  return lines.join("\n");
}

// Author only. A losing publish repeats this against the new head with the
// ORIGINAL intent. Readers never run a merge or look up a prior revision.
export function propose(root, request) {
  const { author, counter, kind, base, value } = request;
  const token = digest(JSON.stringify(request));
  const last = root.data.receipts[author];
  if (last?.token === token) return { author, counter, token };
  if (counter !== (last?.counter ?? 0) + 1) throw Error("Check author counter");

  const source = base?.id ?? token;
  let id = source;
  const now = file(root, source);
  let result;
  switch (kind) {
    case "create":
      result = {
        path: available(root, value.path, null, token),
        text: value.text,
        name: token,
        version: token,
      };
      break;
    case "edit": {
      const text = now && combine(base, now, value);
      if (text === undefined) {
        id = token;
        const path = available(root, now?.path ?? base.path, null, token, true);
        result = { path, text: value, name: token, version: token };
      } else
        result = text === now.text ? now : { ...now, text, version: token };
      break;
    }
    case "rename":
      if (now?.name !== base.name) throw Error("Review stale move");
      result = { ...now, path: available(root, value, id, token), name: token };
      break;
    case "delete":
      if (now && (now.name !== base.name || now.version !== base.version))
        throw Error("Review stale delete");
      break;
    default:
      throw Error("Unknown operation");
  }
  const names = kind === "edit" && id === source ? null : root.data.names;
  return {
    author,
    counter,
    token,
    source,
    expected: revision(now),
    names,
    id,
    result,
  };
}
