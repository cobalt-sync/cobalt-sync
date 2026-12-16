import { mergeLines } from "./line-merge.mjs";
import { encodeText, textOf } from "./notes.mjs";
import { parents } from "./history.mjs";

const limit = 2 * 1024 * 1024;

// Find the common frontier, not just the first common revision. A save
// made after an earlier native join can have several parents. Only edits
// *above* that frontier determine whether this is an imported-file merge.
function fork(history, heads) {
  const revisions = history.revisions;
  function ancestors(id) {
    const seen = new Set(),
      stack = [id];
    while (stack.length) {
      const key = stack.pop();
      if (seen.has(key)) continue;
      seen.add(key);
      stack.push(...revisions.get(key).parents);
    }
    return seen;
  }
  const common = ancestors(heads[0]);
  const branch = new Set(common),
    repeated = new Set();
  for (const head of heads.slice(1)) {
    const seen = ancestors(head);
    for (const id of common) if (!seen.has(id)) common.delete(id);
    for (const id of seen) {
      if (branch.has(id)) repeated.add(id);
      branch.add(id);
    }
  }
  // A subset may already share a newer baseline. A flat N-way diff
  // would reinsert stale lines from that baseline. Use native replay.
  if (heads.length > 2 && [...repeated].some((id) => !common.has(id))) return;
  let imported = false;
  const roots = new Set();
  for (const id of branch) {
    if (common.has(id)) continue;
    const rev = revisions.get(id);
    if (rev.imported || !rev.patch) imported = true;
    for (const parent of rev.parents) if (common.has(parent)) roots.add(parent);
  }
  if (!imported) return;
  // A stale branch can point directly at an older common ancestor.
  const shadowed = new Set();
  if (roots.size > 1)
    for (const id of roots)
      for (const ancestor of ancestors(id))
        if (ancestor !== id) shadowed.add(ancestor);
  return [...roots].filter((id) => !shadowed.has(id)).sort();
}

function decode(bytes) {
  if (bytes.length > limit) return;
  const raw = bytes.toString();
  if (
    !Buffer.from(raw).equals(bytes) ||
    /\0|\r(?!\n)|^excalidraw-plugin:|^```compressed-json/m.test(raw)
  )
    return;
  const text = textOf(bytes).replace(/^\uFEFF/, "");
  if (
    /^---\n(?:(?!^---[ \t]*$)[^\n]*\n)*?kanban-plugin[ \t]*:/m.test(text) &&
    text.startsWith("---\n")
  )
    return;
  if (text.split("\n", 100001).length > 100000) return;
  return text;
}

// Never change the meaning of an old join. Compare against beta.6 replay
// and publish a normal child only if its bytes need correction.
export async function reconcile(history, row) {
  const heads = parents(row);
  if (
    !/\.md$/i.test(row.path) ||
    /\.excalidraw\.md$/i.test(row.path) ||
    heads.length > 8
  )
    return;
  const roots = fork(history, heads);
  if (!roots?.length) return;
  if ([...heads, ...roots].some((id) => history.revisions.get(id).size > limit))
    return;
  const [body, ...others] = roots;
  const base = await history.loadContent({ body, others });
  const values = [];
  for (const id of heads) values.push(await history.loadBytes(id));
  const native = await history.loadContent(row);
  const texts = [base, ...values].map(decode);
  if (texts.includes(undefined)) return;
  const [original, ...versions] = texts;
  // Beta.6 treats opaque multi-writer conflicts as whole files. Keep
  // their selected original and expose the other branches in history.
  if (!history.textBodies(row) && heads.length > 2) return;
  const merged = mergeLines(
    original,
    versions,
    textOf(native).replace(/^\uFEFF/, ""),
  );
  let bytes;
  if (merged === undefined) bytes = values[0];
  else if (merged === versions[0] && !history.textBodies(row))
    bytes = values[0];
  else {
    const bom = values.some((v) => v.toString().startsWith("\uFEFF"))
      ? "\uFEFF"
      : "";
    bytes = encodeText(bom + merged, values[0].includes("\r\n"));
  }
  if (bytes.length > limit) bytes = values[0];
  if (!bytes.equals(native)) return bytes;
}
