import { closeSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function retireProofs(root: string): boolean {
  const runs = join(root, "runs");
  let complete = true;
  try {
    for (const folder of [root, runs]) {
      const info = lstatSync(folder, { throwIfNoEntry: false });
      if (!info) return true;
      if (!info.isDirectory()) return false;
    }
    for (const name of readdirSync(runs)) {
      const directory = join(runs, name);
      try {
        if (!/^run_[0-9a-f-]{36}$/.test(name) || !lstatSync(directory).isDirectory()) {
          complete = false;
          continue;
        }
        const file = join(directory, "run.json");
        const info = lstatSync(file, { bigint: true });
        if (!info.isFile() || info.nlink !== 1n || lstatSync(file + ".next", { throwIfNoEntry: false })) {
          complete = false;
          continue;
        }
        const saved = JSON.parse(readFileSync(file, "utf8"));
        if (saved.spec?.runId !== name || !saved.state || !Number.isSafeInteger(saved.attempts)) {
          complete = false;
          continue;
        }
        if (!Object.hasOwn(saved, "localCopies")) continue;
        const copies = saved.localCopies;
        if (!copies || typeof copies !== "object" || Array.isArray(copies) || Object.entries(copies).some(([id, copy]) =>
          !/^fil_[0-9a-f-]{36}$/.test(id) || !copy || typeof copy !== "object" || Object.keys(copy).sort().join(",") !== "birth,device,inode,sha256")) {
          complete = false;
          continue;
        }
        delete saved.localCopies;
        const next = file + ".next";
        const fd = openSync(next, "wx", 0o600);
        try {
          const written = fstatSync(fd, { bigint: true });
          writeFileSync(fd, JSON.stringify(saved));
          fsyncSync(fd);
          const now = lstatSync(file, { bigint: true }), temp = lstatSync(next, { bigint: true });
          if (now.dev !== info.dev || now.ino !== info.ino || now.ctimeNs !== info.ctimeNs || written.dev !== temp.dev || written.ino !== temp.ino) {
            complete = false;
            continue;
          }
        } finally { closeSync(fd); }
        renameSync(next, file);
      } catch { complete = false; }
    }
  } catch { return false; }
  return complete;
}
