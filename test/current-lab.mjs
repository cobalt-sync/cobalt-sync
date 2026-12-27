// One made-up vault in the server's real storage, without a network. The owner
// writes directly. The phone is the device under test.
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import {
  IndexedFiles,
  inventory,
  openObject,
  prepareBatch,
  signSuccessor,
} from "../shared/current-client.mjs";
import { packPage } from "../shared/current-pack.mjs";
import {
  commitment,
  hash,
  maxChanges,
  publication,
} from "../shared/current-wire.mjs";
import { generateKeyPair } from "../shared/crypto.mjs";
import { signMember } from "../shared/pairing.mjs";
import { prepareVault } from "../shared/snapshot-setup.mjs";
import { id } from "../shared/wire.mjs";
import { prepareSetup } from "../server/snapshot-setup.mjs";
import { openVault } from "../server/snapshot-vault.mjs";
import { defer } from "./cleanup.mjs";
import { temp } from "./dashboard-fixture.mjs";
import { fixture } from "./sample-files.mjs";

async function newVault(dir) {
  const claim = prepareSetup(dir);
  const code = readFileSync(join(dir, "setup-code.txt"), "utf8");
  const setup = prepareVault("http://127.0.0.1", code, "Maya Chen", "Mac");
  const { recovered, ...owner } = await setup.create(
    async (_server, _path, body) => {
      const reply = {
        writeHead: (status) => Object.assign(reply, { status }),
        end: (text) => (reply.json = JSON.parse(text)),
      };
      await claim([Buffer.from(JSON.stringify(body))], reply, () => {});
      return reply;
    },
  );
  const { token, initial } = recovered;
  return { ...owner, activation: { token, initial } };
}

export async function createLab(t, count = 0) {
  const dir = temp(t);
  const owner = await newVault(dir);
  const db = openVault(dir).openActive();
  defer(t, () => db.close());
  function add(label) {
    const { publicKey, privateKey } = generateKeyPair();
    const device = id();
    const { name } = owner.people[owner.device];
    db.enroll(
      signMember(owner.space, owner.secret, {
        device,
        key: publicKey,
        name,
        label,
        role: "owner",
        tone: "iris",
      }),
    );
    owner.keys[device] = publicKey;
    const people = { [device]: { name, tone: "iris" } };
    return { ...owner, device, privateKey, people };
  }
  const phone = add("Phone"),
    other = add("PC");
  // What a device that applied every upload would hold.
  const view = { sequence: 0, names: 0, files: new IndexedFiles() };
  let counter = 0;
  const slots = Array.from({ length: count }, () => id());
  const stats = { objects: 0, bodies: 0 };
  function publish(write) {
    const sequence = db.publish(write);
    if (!sequence || sequence <= view.sequence) return sequence;
    const { device, names, ops } = publication(owner, write.packet);
    const batch = hash(write.packet);
    for (const [slot] of ops) view.files.delete(slot);
    let i = 0;
    for (const [slot, , version] of ops)
      if (version)
        view.files.set(slot, {
          ...openObject(owner, device, slot, write.bodies[i++]),
          version,
          batch,
          author: device,
        });
    view.sequence = sequence;
    view.names += Number(names !== null);
    return sequence;
  }
  /** An upload by any device that has seen everything so far. */
  function prepare(device, count, changes) {
    const write = prepareBatch(device, count, view, changes);
    const root = commitment(inventory(view));
    return { ...write, head: signSuccessor(device, view, root, write.packet) };
  }
  function write(changes) {
    if (!publish(prepare(owner, ++counter, changes)))
      throw Error("Unexpected fixture write conflict");
  }
  for (let i = 0; i < count; i += maxChanges)
    write(
      slots
        .slice(i, i + maxChanges)
        .map((slot, j) => ({ slot, value: fixture(i + j, 0) })),
    );
  return {
    db,
    owner,
    phone,
    other,
    view,
    prepare,
    write,
    slots,
    stats,
    /** Downloads the server still keeps old files for. */
    holds() {
      const own = new DatabaseSync(join(dir, "vault.sqlite"), {
        readOnly: true,
      });
      try {
        return own.prepare("SELECT count(*) AS n FROM holds").get().n;
      } finally {
        own.close();
      }
    },
    remote: {
      snapshot: (_challenge, root, since) =>
        db.pairedSnapshot(root, 120000, since, phone.device),
      release: db.release,
      publish,
      read(items) {
        const page = packPage(db.read, items);
        let j = 0;
        for (let i = 0; i < page.length; i += 4 + page.readUInt32BE(i)) {
          if (items[j++][0] === "body") stats.bodies++;
          stats.objects++;
        }
        return page;
      },
    },
  };
}
