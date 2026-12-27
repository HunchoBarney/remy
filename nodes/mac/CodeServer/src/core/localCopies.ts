import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readdirSync, readSync, unlinkSync, writeFileSync, type BigIntStats } from "node:fs";
import { join } from "node:path";
import type { Journal } from "./journal.ts";

export interface LocalCopy {
  readonly volume: string;
  readonly inode: string;
  readonly createdNs: string;
  readonly sha256: string;
}

export const identity = (info: BigIntStats, sha256: string): LocalCopy => ({
  volume: String(info.dev), inode: String(info.ino), createdNs: String(info.birthtimeNs), sha256,
});

function matches(info: BigIntStats, proof: LocalCopy) {
  return info.isFile() && String(info.dev) === proof.volume && String(info.ino) === proof.inode && String(info.birthtimeNs) === proof.createdNs;
}

export function inspectCopy(path: string, proof: LocalCopy): "missing" | "different" | "same" {
  const before = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!before) return "missing";
  if (!matches(before, proof)) return "different";
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!matches(fstatSync(fd, { bigint: true }), proof)) return "different";
    const hash = createHash("sha256");
    const data = Buffer.alloc(64 * 1024);
    for (;;) {
      const n = readSync(fd, data);
      if (!n) break;
      hash.update(data.subarray(0, n));
    }
    const after = lstatSync(path, { bigint: true });
    if (!matches(after, proof) || before.ctimeNs !== after.ctimeNs) throw new Error("A task file changed while it was being checked.");
    return hash.digest("hex") === proof.sha256 ? "same" : "different";
  } finally {
    closeSync(fd);
  }
}

export function download(journal: Journal, id: string, coming: string, path: string, checkAccess: () => void) {
  const fd = openSync(coming, "wx", 0o600);
  const original = fstatSync(fd, { bigint: true });
  const hash = createHash("sha256");
  let recorded = false;
  let published = false;
  const proof = () => identity(original, hash.copy().digest("hex"));
  return {
    append(bytes: Buffer) {
      writeFileSync(fd, bytes);
      hash.update(bytes);
    },
    publish() {
      fsyncSync(fd);
      const saved = proof();
      if (inspectCopy(coming, saved) !== "same") throw new Error("The downloaded file changed.");
      if (journal.saved.localCopies?.[id]) throw new Error("There is already a copy of this file.");
      checkAccess();
      journal.setCopy(id, saved);
      recorded = true;
      checkAccess();
      linkSync(coming, path);
      published = true;
      return saved;
    },
    close() {
      closeSync(fd);
      if (inspectCopy(coming, proof()) === "same") unlinkSync(coming);
      if (recorded && !published) journal.setCopy(id, undefined);
    },
  };
}

function entries(folder: string): string[] {
  const info = lstatSync(folder, { throwIfNoEntry: false });
  if (!info) return [];
  if (!info.isDirectory()) throw new Error("The task files folder is unavailable.");
  return readdirSync(folder);
}

export function reconcileCopies(journal: Journal, root: string, shown: string, ids?: readonly string[]) {
  const saved = journal.saved;
  if (!saved.localCopies) return;
  const work = saved.spec?.workspace ?? journal.runId;
  if (!/^[\w-]+$/.test(work)) return;
  if (lstatSync(root, { throwIfNoEntry: false })?.isDirectory() === false) throw new Error("The task files folder is unavailable.");
  const folder = join(root, work);
  const files = entries(folder);
  const images = entries(shown);
  for (const [id, proof] of Object.entries(saved.localCopies)) {
    if ((ids && !ids.includes(id)) || !/^fil_[0-9a-f-]{36}$/.test(id)) continue;
    const candidates = [
      ...entries(join(folder, id)).map((name) => join(folder, id, name)),
      ...files.filter((name) => name.startsWith(id + ".") && /^\.\d+\.\d+$/.test(name.slice(id.length))).map((name) => join(folder, name)),
      ...images.filter((name) => name.replace(/\.(png|jpg|webp|gif)$/, "").endsWith("-" + id.slice(4))).map((name) => join(shown, name)),
    ];
    if (!candidates.some((path) => inspectCopy(path, proof) === "same")) journal.setCopy(id, undefined);
  }
}
