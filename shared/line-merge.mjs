import { diffArrays } from "diff";
import { spans } from "./notes.mjs";

function quotePrefix(line) {
  return /^(?:[ \t]*>)+/.exec(line)?.[0] ?? "";
}
function tableStart(header, divider) {
  const prefix = quotePrefix(header);
  if (!divider || quotePrefix(divider) !== prefix) return false;
  divider = divider.slice(prefix.length);
  return (
    header.includes("|") &&
    divider.includes("|") &&
    divider
      .trim()
      .replace(/^\||\|$/g, "")
      .split("|")
      .every((cell) => /^:?-+:?$/.test(cell.trim()))
  );
}
// Treat complete fenced blocks as indivisible lines. Delimiters and
// payload must stay together even when only the language label differs.
function markdownLines(body) {
  const lines = body.split("\n");
  const out = [];
  let start = -1,
    fence;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(
      /^[ \t]*(?:(?:>[ \t]*|(?:[-+*]|\d+[.)])[ \t]+))*/,
      "",
    );
    if (start < 0) {
      if (tableStart(lines[i], lines[i + 1])) {
        const first = i++;
        while (lines[i + 1]?.includes("|")) i++;
        out.push(lines.slice(first, i + 1).join("\n"));
        continue;
      }
      const open = /^ {0,3}(~{3,}|\x60{3,})/.exec(line);
      if (!open) {
        out.push(lines[i]);
        continue;
      }
      start = i;
      fence = open[1];
    } else {
      const close = /^ {0,3}(~{3,}|\x60{3,})[ \t]*$/.exec(line);
      if (close && close[1].startsWith(fence)) {
        out.push(lines.slice(start, i + 1).join("\n"));
        start = -1;
      }
    }
  }
  return start < 0 ? out : out.concat(lines.slice(start));
}
export function changes(base, side, tokenize) {
  const lines = tokenize(side.body);
  let left = 0,
    right = base.length,
    end = lines.length;
  while (left < right && left < end && base[left] === lines[left]) left++;
  while (right > left && end > left && base[right - 1] === lines[end - 1]) {
    right--;
    end--;
  }
  if (left === right && left === end) return [];
  const inserted = lines.slice(left, end);
  const replace = () => [{ from: left, to: right, lines: inserted, side }];
  if (left === right || left === end) return replace();
  if (right - left === end - left) {
    // Equal-sized rewrites often include adjacent independent rows. Keep
    // their coordinates when no unchanged line has moved to another slot.
    const old = new Set(base.slice(left, right));
    if (!inserted.some((line, i) => line !== base[left + i] && old.has(line))) {
      const runs = [];
      for (let pos = left; pos < right;) {
        if (base[pos] === lines[pos]) {
          pos++;
          continue;
        }
        const from = pos;
        while (pos < right && base[pos] !== lines[pos]) pos++;
        runs.push({ from, to: pos, lines: lines.slice(from, pos), side });
      }
      return runs;
    }
  }
  const parts = diffArrays(base.slice(left, right), inserted, {
    maxEditLength: 128,
  });
  if (!parts) {
    // Preserve unchanged islands in long, unequal rewrites. Match each
    // line at most once and in order, even for heavily repeated input.
    const positions = new Map();
    for (let i = left; i < right; i++) {
      if (!positions.has(base[i])) positions.set(base[i], []);
      positions.get(base[i]).push(i);
    }
    const cursors = new Map(),
      runs = [];
    let from = left,
      start = left;
    function flush(to, stop) {
      if (from !== to || start !== stop)
        runs.push({ from, to, lines: lines.slice(start, stop), side });
      from = to + 1;
      start = stop + 1;
    }
    for (let i = left; i < end; i++) {
      const hits = positions.get(lines[i]);
      if (!hits) continue;
      let j = cursors.get(hits) ?? 0;
      while (j < hits.length && hits[j] < from) j++;
      cursors.set(hits, j);
      if (j < hits.length) flush(hits[j], i);
    }
    flush(right, end);
    return runs;
  }
  const out = [];
  let pos = left,
    run;
  for (const part of parts) {
    if (!part.removed && !part.added) {
      pos += part.count;
      run = undefined;
      continue;
    }
    if (!run) {
      run = { from: pos, to: pos, lines: [], side };
      out.push(run);
    }
    if (part.removed) run.to = pos += part.count;
    else run.lines = part.value;
  }
  return out;
}

function region(base, start, end, group, record) {
  if (group.length === 1) return group[0].lines;
  const bySide = new Map();
  for (const edit of group) {
    if (!bySide.has(edit.side)) bySide.set(edit.side, []);
    bySide.get(edit.side).push(edit);
  }
  const sides = [...bySide.keys()].sort(order);
  const unique = new Map();
  for (const side of sides) {
    let at = start;
    const output = [];
    for (const change of bySide.get(side)) {
      output.push(base.slice(at, change.from), change.lines);
      at = change.to;
    }
    output.push(base.slice(at, end));
    const lines = output.flat();
    if (lines.length) unique.set(JSON.stringify(lines), lines);
  }
  const values = [...unique.values()];
  if (
    end === start + 1 &&
    base[start].includes("\n") &&
    values.length === sides.length &&
    values.every((lines) => lines.length === 1)
  ) {
    const old = base[start].split("\n");
    const versions = values.map(([body], i) => ({ ...sides[i], body }));
    if (
      tableStart(old[0], old[1]) ||
      versions.every(
        ({ body }) =>
          body.startsWith(old[0] + "\n") && body.endsWith("\n" + old.at(-1)),
      )
    ) {
      let conflict = false;
      const inside = mergeBody(
        base[start],
        versions,
        () => {
          conflict = true;
        },
        (text) => text.split("\n"),
      );
      if (!conflict) return [inside];
      if (tableStart(old[0], old[1])) {
        // Without a blank line the next header becomes another data row.
        record(start, end, sides);
        return [
          versions
            .map(({ body }) => body)
            .join("\n" + quotePrefix(old[0]) + "\n"),
        ];
      }
    }
  }

  if (values.length < 2) return values[0] ?? [];
  // Preserve beta.6's disjoint inline changes (task checkbox vs due date,
  // for example). Only combine ranges separated by unchanged text.
  if (
    end === start + 1 &&
    !base[start].includes("\n") &&
    base[start].length < 8192 &&
    values.every(
      (v) => v.length === 1 && !v[0].includes("\n") && v[0].length < 8192,
    )
  ) {
    const edits = values
      .flatMap(([line]) => spans(base[start], line))
      .sort((a, b) => a.from - b.from);
    if (edits.every((e, i) => !i || e.from > edits[i - 1].to)) {
      let line = base[start];
      for (const e of edits.reverse())
        line = line.slice(0, e.from) + e.value + line.slice(e.to);
      return [line];
    }
  }
  record(start, end, sides);
  return values.flat();
}
const order = (a, b) => a.source - b.source;
function mergeBody(text, sides, record, tokenize) {
  const lines = tokenize(text);
  const branches = sides.map((side) => changes(lines, side, tokenize));
  // Identically aligned edits need no coordinate splitting or sorting.
  // Stream the ranges in order, including densely alternating changes.
  const first = branches[0];
  if (
    first &&
    branches.every(
      (branch) =>
        branch.length === first.length &&
        branch.every(
          (h, i) => h.from === first[i].from && h.to === first[i].to,
        ),
    )
  ) {
    const parts = [];
    let at = 0;
    for (let i = 0; i < first.length; i++) {
      const { from, to } = first[i];
      if (at < from) parts.push(lines.slice(at, from));
      parts.push(
        region(
          lines,
          from,
          to,
          branches.map((branch) => branch[i]),
          record,
        ),
      );
      at = to;
    }
    parts.push(lines.slice(at));
    return parts.flat().join("\n");
  }
  const hunks = branches.flat();
  // Split aligned runs only at another writer's boundaries. A one-line
  // overlap must not duplicate its non-overlapping neighbors.
  const cuts = [...new Set(hunks.flatMap((h) => [h.from, h.to]))].sort(
    (a, b) => a - b,
  );
  const indices = new Map(cuts.map((v, i) => [v, i]));
  const edits = [];
  for (const h of hunks) {
    if (h.to === h.from || h.to - h.from !== h.lines.length) {
      edits.push(h);
      continue;
    }
    for (let i = indices.get(h.from); cuts[i] < h.to; i++) {
      const from = cuts[i],
        to = cuts[i + 1];
      edits.push({
        from,
        to,
        side: h.side,
        lines: h.lines.slice(from - h.from, to - h.from),
      });
    }
  }
  edits.sort((a, b) => a.from - b.from || a.to - b.to);
  const out = [];
  let at = 0;
  for (let i = 0; i < edits.length;) {
    const start = edits[i].from;
    let end = edits[i].to;
    const first = i++;
    while (
      i < edits.length &&
      (edits[i].from < end ||
        (start === end && edits[i].from === start && edits[i].to === start))
    ) {
      end = Math.max(end, edits[i++].to);
    }
    out.push(
      lines.slice(at, start),
      region(lines, start, end, edits.slice(first, i), record),
    );
    at = end;
  }
  out.push(lines.slice(at));
  return out.flat().join("\n");
}

// Parse only simple one-line properties. If the header boundary changes,
// diff the entire file in ONE coordinate system. Splitting just one side
// into header and body would treat moved text as a deletion + insertion.
function split(text) {
  const lines = text.split("\n");
  if (lines[0] !== "---") return;
  const end = lines.findIndex((v, i) => i > 0 && /^---[ \t]*$/.test(v));
  if (end < 1) return;
  const fields = new Map();
  for (const line of lines.slice(1, end)) {
    const key = /^([A-Za-z_][\w.-]*):(?:[ \t]|$)/.exec(line)?.[1];
    if (!key || fields.has(key)) return;
    fields.set(key, line);
  }
  return {
    fields,
    close: lines[end],
    body: lines.slice(end + 1).join("\n"),
    newline: end < lines.length - 1,
  };
}

function properties(base, sides, native) {
  const keys = new Set(
    [native ?? base, base, ...sides].flatMap((s) => [...s.fields.keys()]),
  );
  const lines = ["---"];
  for (const key of keys) {
    const before = base.fields.get(key);
    const changes = [
      ...new Set(
        sides.map((s) => s.fields.get(key)).filter((v) => v !== before),
      ),
    ];
    const kept = changes.filter((v) => v !== undefined);
    const current = native?.fields.get(key);
    const line = !changes.length
      ? before
      : kept.includes(current)
        ? current
        : kept[0];
    if (line !== undefined) lines.push(line);
  }
  lines.push(base.close);
  return lines.join("\n");
}

export function mergeLines(original, versions, native) {
  const distinct = [...new Set(versions.filter((v) => v !== original))];
  if (distinct.length < 2) return distinct[0] ?? original;
  if (
    !original.includes("\n") &&
    original.length > 8192 &&
    versions.every((s) => !s.includes("\n"))
  ) {
    // Avoid word tokenization of long unbroken lines. Retain a verified
    // native join of disjoint prefix/suffix edits.
    const ranges = distinct
      .map((s) => {
        let start = 0,
          end = original.length,
          stop = s.length;
        while (start < end && original[start] === s[start]) start++;
        while (
          end > start &&
          stop > start &&
          original[end - 1] === s[stop - 1]
        ) {
          end--;
          stop--;
        }
        return { start, end, value: s.slice(start, stop) };
      })
      .sort((a, b) => b.start - a.start);
    if (ranges.every((r, i) => !i || r.end < ranges[i - 1].start)) {
      let result = original;
      for (const r of ranges)
        result = result.slice(0, r.start) + r.value + result.slice(r.end);
      return result;
    }
  }
  let base = split(original);
  const parsed = versions.map(split);
  // Two independent new headers share an empty property set. A wrapped
  // property already present in the original still needs a whole-file diff.
  if (
    !base &&
    !original.startsWith("---\n") &&
    parsed.every(Boolean) &&
    !/^[A-Za-z_][\w.-]*:(?:[ \t]|$)/m.test(original)
  )
    base = { fields: new Map(), body: original, close: "---" };
  else if (base && parsed.every(Boolean)) {
    // Treat a moved closer as an insertion at its new position. Leaving
    // both delimiters in the diff can align them instead of the crossed
    // field, duplicating that field when another writer edits its value.
    const withoutClose = (s) =>
      ["---", ...s.fields.values(), ...(s.newline ? [s.body] : [])].join("\n");
    const moved = parsed.filter(
      (s) =>
        s.fields.size !== base.fields.size &&
        withoutClose(s) === withoutClose(base),
    );
    if (
      moved.length &&
      moved.every((s) => s.fields.size === moved[0].fields.size) &&
      parsed.every(
        (s) =>
          moved.includes(s) ||
          (s.fields.size === base.fields.size &&
            [...s.fields.keys()].every((key) => base.fields.has(key))),
      )
    ) {
      return mergeBody(
        withoutClose(base),
        parsed.map((s, source) => ({
          source,
          body: moved.includes(s) ? versions[source] : withoutClose(s),
        })),
        () => {},
        markdownLines,
      );
    }
  }
  const stable = base && parsed.every(Boolean);
  const sides = versions.map((text, source) => ({
    body: stable ? parsed[source].body : text,
    source,
  }));
  let collision = false;
  const body = mergeBody(
    stable ? base.body : original,
    sides,
    () => {
      collision = true;
    },
    markdownLines,
  );
  if (stable) {
    const header = properties(base, parsed, split(native));
    return header + (body || parsed.some((s) => s.newline) ? "\n" : "") + body;
  }
  // A single-line file is itself a whole-file alternative. Preserve the
  // existing intact choice and the other signed copy in history.
  if (
    collision &&
    !original.includes("\n") &&
    versions.includes(native) &&
    versions.every((s) => !s.includes("\n"))
  )
    return native;
  if (
    collision &&
    [original, ...versions].some((s) => s.startsWith("---\n")) &&
    body.startsWith("---\n") &&
    !split(body)
  )
    return undefined;
  return body;
}
