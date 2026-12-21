// Runs only after an explicit full check. The beta channel authenticates the
// sender, vault and epoch before passing us a presence message. A reserved
// non-file ID makes old clients ignore it without hiding the user's cursor.
import { id, validId } from "./wire.mjs";
import { digest } from "./files.mjs";

const marker = "cobalt/upgrade/check/1";
const interval = 15000;
const lifetime = 10 * 60000;
const isHash = (s) => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
export const isComparison = (p) => p.file === marker;

export function compareDevices(
  self,
  members,
  checkpoint,
  send,
  now = Date.now,
) {
  const active = members.filter((m) => !m.removed);
  const ids = new Set(active.map((m) => m.device));
  if (
    !ids.has(self) ||
    ids.size !== active.length ||
    !active.every((m) => validId(m.device)) ||
    !isHash(checkpoint)
  )
    return;
  const roster = digest(Buffer.from(JSON.stringify([...ids].sort())));
  ids.delete(self);
  const replies = new Map(),
    answered = new Map();
  const began = now();
  let challenge,
    sent = began;
  const expired = (t) => t < began || t - began >= lifetime;
  function emit(data) {
    send({ file: marker, at: now(), here: false, ...data });
  }
  function tick() {
    const t = now();
    if (expired(t)) return false;
    if (ids.size && (!challenge || t < sent || t - sent >= interval)) {
      challenge = id();
      sent = t;
      emit({ ask: challenge });
    }
    return true;
  }
  function receive(device, p) {
    const t = now();
    if (expired(t) || !ids.has(device) || !isComparison(p)) return;
    if (validId(p.ask)) {
      const last = answered.get(device);
      if (last && (last.ask === p.ask || t - last.at < 1000)) return;
      answered.set(device, { ask: p.ask, at: t });
      emit({ answer: p.ask, checkpoint, roster });
    } else if (
      challenge &&
      p.answer === challenge &&
      t >= sent &&
      t - sent < interval &&
      isHash(p.checkpoint) &&
      isHash(p.roster) &&
      replies.get(device)?.challenge !== challenge
    ) {
      replies.set(device, {
        challenge,
        sent,
        matches: p.checkpoint === checkpoint && p.roster === roster,
      });
    }
  }
  function status() {
    const t = now();
    if (expired(t)) return "Check expired. Check files again.";
    if (!ids.size) return "This is the only active device.";
    const waiting = [],
      different = [];
    let matched = 1;
    for (const m of active) {
      if (m.device === self) continue;
      const response = replies.get(m.device);
      const name = m.label || m.name || m.device.slice(0, 8);
      if (!response || t < response.sent || t - response.sent >= 2 * interval)
        waiting.push(name);
      else if (!response.matches) different.push(name);
      else matched++;
    }
    let text = matched + " of " + active.length + " devices matched.";
    if (different.length)
      text +=
        " Different checkpoint or device list on " +
        different.join(", ") +
        ". Let sync finish and check again.";
    if (waiting.length)
      text += " Open Obsidian and check files on " + waiting.join(", ") + ".";
    return text;
  }
  return { tick, receive, status };
}
