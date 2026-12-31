import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, type BigIntStats } from "node:fs";
import { dirname } from "node:path";

export interface CheckInput { bytes: string; stamps: string }

const git = (...args: string[]) => execFileSync("git", ["-c", "core.fsmonitor=false", ...args],
  { encoding: "utf8", maxBuffer: 4 * 1024 * 1024, timeout: 15_000 });
const entries = (out: string) => {
  if ((out && !out.endsWith("\0")) || out.includes("\ufffd")) throw new Error("Unusable check paths.");
  return out.split("\0").slice(0, -1);
};
const stamp = (file: BigIntStats) => [file.dev, file.ino, file.mode, file.size, file.ctimeNs, file.mtimeNs].join(":");
const add = (hash: ReturnType<typeof createHash>, path: string, value: string) => hash.update(JSON.stringify([path, value]));

function delivered(head: string): string {
  const entriesByPath = entries(git("ls-tree", "-r", "-z", head)).map((entry) => {
    const match = /^(100644|100755) blob ([0-9a-f]{40}|[0-9a-f]{64})\t([\s\S]+)$/.exec(entry);
    if (!match) throw new Error("Unusable delivered entry.");
    return [match[3]!, match[1]! + ":" + match[2]!] as const;
  });
  const bytes = createHash("sha256");
  for (const [path, blob] of entriesByPath.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) add(bytes, path, blob);
  return bytes.digest("hex");
}

function capture(): CheckInput {
  const format = git("rev-parse", "--show-object-format").trim();
  if (format !== "sha1" && format !== "sha256") throw new Error("Unknown Git object format.");
  const bytes = createHash("sha256");
  const stamps = createHash("sha256");
  const block = Buffer.allocUnsafe(64 * 1024);
  let remaining = 128 * 1024 * 1024;
  const parents = new Set<string>();
  for (const path of new Set(entries(git("ls-files", "--cached", "--others", "--exclude-standard", "-z")).sort())) {
    const before = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!before) continue;
    if (!before.isFile() || before.size > remaining) throw new Error("Unusable check input.");
    for (let dir = dirname(path); !parents.has(dir); dir = dirname(dir)) {
      const info = lstatSync(dir, { bigint: true });
      if (!info.isDirectory()) throw new Error("Unusable check directory.");
      parents.add(dir);
      add(stamps, dir, stamp(info));
      if (dir === ".") break;
    }
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
    try {
      const identity = stamp(before);
      if (stamp(fstatSync(fd, { bigint: true })) !== identity) throw new Error("Check input changed.");
      const hash = createHash(format).update("blob " + before.size + "\0");
      let size = 0;
      for (let n; (n = readSync(fd, block)) !== 0;) {
        remaining -= n;
        size += n;
        if (remaining < 0 || BigInt(size) > before.size) throw new Error("Check input grew.");
        hash.update(block.subarray(0, n));
      }
      if (BigInt(size) !== before.size || stamp(fstatSync(fd, { bigint: true })) !== identity ||
          stamp(lstatSync(path, { bigint: true })) !== identity) throw new Error("Check input changed.");
      const mode = process.platform !== "win32" && (before.mode & 0o100n) ? "100755" : "100644";
      add(bytes, path, mode + ":" + hash.digest("hex"));
      add(stamps, path, identity);
    } finally { closeSync(fd); }
  }
  return { bytes: bytes.digest("hex"), stamps: stamps.digest("hex") };
}

try {
  const head = process.argv[2];
  console.log(JSON.stringify(head ? delivered(head) : capture()));
} catch { process.exitCode = 1; }
