// Combine two edits of one note against the version both started from.
// Return nothing unless every change has an unambiguous place. The caller
// then keeps one version whole and saves the other as a conflict copy.
import { diffArrays } from "diff";

export const mergeLimit = 1024 * 1024;
const blank = (line) => !line.trim();
const equal = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

// Drawings and boards store data as Markdown. Leave those files whole.
export const mergeable = (path) =>
  /\.(md|txt)$/i.test(path) && !/\.excalidraw\.md$/i.test(path);
function decode(bytes) {
  if (bytes.length > mergeLimit) return;
  const text = bytes.toString();
  const plain = text.replaceAll("\r\n", "\n");
  if (
    !Buffer.from(text).equals(bytes) ||
    /[\0\r]|^excalidraw-plugin:|^kanban-plugin:|^```compressed-json/m.test(
      plain,
    ) ||
    (plain !== text && /(^|[^\r])\n/.test(text))
  )
    return;
  return plain;
}

export function mergeText(path, base, local, incoming) {
  if (!mergeable(path)) return;
  const texts = [base, local, incoming].map(decode);
  if (texts.includes(undefined)) return;
  const merged = mergeNote(...texts.map((text) => text.split("\n")));
  if (!merged) return;
  const crlf = incoming.includes("\r\n");
  const bytes = Buffer.from(merged.join(crlf ? "\r\n" : "\n"));
  return bytes.length <= mergeLimit ? bytes : undefined;
}

// Unchanged lines at both ends never reach the slower comparison.
function trim(base, side) {
  let from = 0,
    to = base.length,
    end = side.length;
  while (from < to && from < end && base[from] === side[from]) from++;
  while (to > from && end > from && base[to - 1] === side[end - 1]) {
    to--;
    end--;
  }
  return { from, to, lines: side.slice(from, end) };
}

function changes(base, side) {
  const { from, to, lines } = trim(base, side);
  if (from === to || !lines.length)
    return from === to && !lines.length ? [] : [{ from, to, lines }];
  const parts = diffArrays(base.slice(from, to), lines, {
    maxEditLength: 1000,
  });
  if (!parts) return [{ from, to, lines }];
  const out = [];
  let at = from,
    open;
  for (const { added, removed, value } of parts) {
    if (!added && !removed) {
      at += value.length;
      open = undefined;
      continue;
    }
    if (!open) out.push((open = { from: at, to: at, lines: [] }));
    if (added) append(open.lines, value);
    else open.to = at += value.length;
  }
  return out;
}

// Spreading a very long list into push() overflows the stack.
function append(list, items) {
  for (const item of items) list.push(item);
}

function mergeLines(base, local, incoming) {
  // A side that kept none of the original lines may be a different note under
  // the same name. Only a change within those lines can be combined.
  const lines = new Set(base.filter((line) => !blank(line)));
  if (lines.size)
    for (const side of [local, incoming])
      if (side.length !== base.length && !side.some((v) => lines.has(v)))
        return;
  const sides = [changes(base, local), changes(base, incoming)];
  const out = [];
  let at = 0;
  while (sides[0].length || sides[1].length) {
    const start = Math.min(...sides.map((s) => s[0]?.from ?? Infinity));
    let end = start;
    const taken = [[], []];
    // An insertion beside a replaced line is separate from it. Two
    // insertions in the same place, or any overlap, are settled together.
    for (let grew = true; grew;) {
      grew = false;
      for (const i of [0, 1]) {
        const next = sides[i][0];
        const point = next?.from === next?.to;
        if (
          next &&
          (next.from < end ||
            (next.from === start &&
              end === start &&
              (point || !taken[1 - i].length) &&
              !taken[i].length))
        ) {
          taken[i].push(sides[i].shift());
          end = Math.max(end, next.to);
          grew = true;
        }
      }
    }
    append(out, base.slice(at, start));
    const [l, r] = taken.map((edits) => {
      const lines = [];
      let from = start;
      for (const edit of edits) {
        append(lines, base.slice(from, edit.from));
        append(lines, edit.lines);
        from = edit.to;
      }
      return lines.concat(base.slice(from, end));
    });
    const settled = !taken[0].length
      ? r
      : !taken[1].length
        ? l
        : settle(base.slice(start, end), l, r);
    if (!settled) return;
    append(out, settled);
    at = end;
  }
  return out.concat(base.slice(at));
}

function settle(base, local, incoming) {
  if (equal(local, incoming)) return local;
  // Both added lines in one place, such as the end of a daily note.
  if (base.every(blank)) {
    if (incoming.every(blank)) return local;
    if (local.every(blank)) return incoming;
    const [longer, shorter] =
      local.length > incoming.length ? [local, incoming] : [incoming, local];
    // One already includes the other after an interrupted merge.
    for (let i = 0; i + shorter.length <= longer.length; i++)
      if (equal(longer.slice(i, i + shorter.length), shorter)) return longer;
    const [a, b] = [local, incoming].map((s) => s.find((v) => !blank(v)));
    // Two versions of one new line are not two separate additions.
    if (a.startsWith(b) || b.startsWith(a)) return;
    return [...incoming, ...local];
  }
  if (local.length !== base.length || incoming.length !== base.length) return;
  const lines = base.map((line, i) => words(line, local[i], incoming[i]));
  return lines.includes(undefined) ? undefined : lines;
}

// A paragraph is a single line. Treat everything between a writer's first
// and last changed word as theirs, and require an untouched word between.
function words(base, local, incoming) {
  if (local === incoming || incoming === base) return local;
  if (local === base) return incoming;
  const tokens = base.split(/(\s+)/);
  const [first, last] = [local, incoming]
    .map((side) => trim(tokens, side.split(/(\s+)/)))
    .sort((a, b) => a.from - b.from);
  if (last.from <= first.to || tokens.slice(first.to, last.from).every(blank))
    return;
  return [
    ...tokens.slice(0, first.from),
    ...first.lines,
    ...tokens.slice(first.to, last.from),
    ...last.lines,
    ...tokens.slice(last.to),
  ].join("");
}

// Note properties are combined by name, so a line can never end up under a
// different property and each name appears once.
function split(lines) {
  if (lines[0].trimEnd() !== "---") return { body: lines };
  const end = lines.findIndex((line, i) => i && line.trimEnd() === "---");
  // Leave a note alone if its property block may be read in different ways.
  if (lines[0] !== "---" || lines[end] !== "---") return;
  const fields = new Map();
  let open;
  for (const line of lines.slice(1, end)) {
    const name = /^([^\s#-][^:]*):(?:\s|$)/.exec(line)?.[1];
    if (name === undefined) {
      if (!open) return;
      open.push(line);
    } else {
      if (fields.has(name)) return;
      fields.set(name, (open = [line]));
    }
  }
  return { fields, body: lines.slice(end + 1) };
}

function mergeNote(...notes) {
  const parts = notes.map(split);
  if (parts.includes(undefined)) return;
  const [base, local, incoming] = parts;
  const body = mergeLines(base.body, local.body, incoming.body);
  if (!body) return;
  const header = [];
  const names = [incoming, local].flatMap((p) => [...(p.fields?.keys() ?? [])]);
  for (const name of new Set(names)) {
    const [b, l, i] = parts.map((p) => p.fields?.get(name));
    const field = mergeField(b, l, i);
    if (!field) return;
    append(header, field);
  }
  const kept = base.fields
    ? local.fields && incoming.fields
    : local.fields || incoming.fields;
  return header.length || kept ? ["---", ...header, "---", ...body] : body;
}

// An empty result means the property was removed.
function mergeField(base, local, incoming) {
  const same = (a, b) => a === b || (a && b && equal(a, b));
  if (same(local, incoming) || same(base, incoming)) return local ?? [];
  if (same(base, local)) return incoming ?? [];
  if (!local || !incoming) return;
  if (base?.length === 1 && local.length === 1 && incoming.length === 1) {
    const line = words(base[0], local[0], incoming[0]);
    return line === undefined ? undefined : [line];
  }
  // Items added to one list on both devices.
  const [head, ...items] = local;
  const all = [items, incoming.slice(1), base?.slice(1) ?? []];
  if (
    incoming[0] !== head ||
    (base && base[0] !== head) ||
    !all.flat().every((line) => /^\s*- /.test(line))
  )
    return;
  const merged = mergeLines(all[2], all[0], all[1]);
  // Mixed indentation would break every property of the note.
  const indents = new Set(merged?.map((line) => line.search(/\S/)));
  return indents.size > 1 ? undefined : merged && [head, ...merged];
}
