import { createHash } from "node:crypto";
import { closeSync, constants, fchownSync, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readSync, unlinkSync, writeFileSync, type BigIntStats } from "node:fs";
import { dirname } from "node:path";
import { Proofs } from "./retire-proofs.ts";
import type { Journal } from "./journal.ts";
import type { Identity } from "./proc.ts";

export interface LocalCopy {
  device: string;
  inode: string;
  birth: string;
  sha256: string;
}

export const unconfirmed = () => new Error("This computer couldn't confirm removal of a task file.");

export function identity(info: BigIntStats, sha256: string): LocalCopy {
  if (!info.isFile() || info.dev <= 0n || info.ino <= 0n || info.birthtimeNs <= 0n) throw unconfirmed();
  return { device: String(info.dev), inode: String(info.ino), birth: String(info.birthtimeNs), sha256 };
}

function matches(info: BigIntStats, proof: LocalCopy) {
  const now = identity(info, "");
  if (now.device !== proof.device) throw unconfirmed();
  return now.inode === proof.inode && now.birth === proof.birth;
}

export function inspect(path: string, proof: LocalCopy): "missing" | "different" | "same" {
  const before = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!before) return "missing";
  if (![proof.device, proof.inode, proof.birth].every((n) => /^[1-9]\d*$/.test(n)) || !/^[a-f0-9]{64}$/.test(proof.sha256)) throw unconfirmed();
  if (!matches(before, proof)) return "different";
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stable = (info: BigIntStats) => matches(info, proof) && info.ctimeNs === before.ctimeNs && info.size === before.size;
    if (!stable(fstatSync(fd, { bigint: true }))) throw unconfirmed();
    const hash = createHash("sha256");
    const bytes = Buffer.alloc(64 * 1024);
    let read = 0n;
    for (;;) {
      const n = readSync(fd, bytes);
      if (!n) break;
      read += BigInt(n);
      hash.update(bytes.subarray(0, n));
    }
    if (read !== before.size || !stable(fstatSync(fd, { bigint: true })) || !stable(lstatSync(path, { bigint: true }))) throw unconfirmed();
    return hash.digest("hex") === proof.sha256 ? "same" : "different";
  } finally {
    closeSync(fd);
  }
}

export function download(run: Journal, id: string, coming: string, path: string, as?: Identity) {
  const proofs = new Proofs(dirname(dirname(run.dir)));
  const work = run.saved.spec.workspace ?? run.id;
  const fd = openSync(coming, "wx", 0o600);
  const original = fstatSync(fd, { bigint: true });
  const hash = createHash("sha256");
  let closed = false;
  let pending: LocalCopy | undefined;
  const proof = () => identity(original, hash.copy().digest("hex"));
  return {
    append(bytes: Buffer) {
      writeFileSync(fd, bytes);
      hash.update(bytes);
    },
    publish() {
      if (as) fchownSync(fd, as.uid, as.gid);
      fsyncSync(fd);
      const saved = proof();
      if (inspect(coming, saved) !== "same") throw unconfirmed();
      pending = saved;
      proofs.set(work, id, saved);
      linkSync(coming, path);
      pending = undefined;
      return saved;
    },
    close() {
      if (closed) return;
      closed = true;
      closeSync(fd);
      if (inspect(coming, proof()) === "same") unlinkSync(coming);
      if (pending) {
        proofs.discardStage(work);
        const committed = proofs.read(work)[id];
        if (committed && matches(original, committed) && committed.sha256 === pending.sha256 && inspect(path, committed) !== "same") {
          proofs.set(work, id);
        }
      }
    },
  };
}
