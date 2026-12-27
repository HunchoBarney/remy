import { lstatSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { replace } from "./journal.ts";
import type { LocalCopy } from "./pc-copy.ts";

const workID = /^run_[0-9a-f-]{36}$/;
const fileID = /^fil_[0-9a-f-]{36}$/;
const invalid = () => new Error("This computer couldn't verify its local task file records.");

function regular(path: string) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info && (!info.isFile() || info.nlink !== 1)) throw invalid();
  return info;
}

export class Proofs {
  private readonly dir: string;

  constructor(root: string) { this.dir = join(root, "local-copies"); }

  private available() {
    const info = lstatSync(this.dir, { throwIfNoEntry: false });
    if (info && !info.isDirectory()) throw invalid();
    return !!info;
  }

  works(): string[] {
    if (!this.available()) return [];
    return [...new Set(readdirSync(this.dir).map((name) => name.replace(/\.next$/, "")).filter((name) => workID.test(name)))];
  }

  empty(): boolean {
    return !this.available() || !readdirSync(this.dir).length;
  }

  discardStage(work: string, absentId?: string): string[] {
    const next = this.path(work) + ".next";
    let staged: Record<string, LocalCopy>;
    try {
      if (!this.available() || !regular(next)) return [];
      staged = this.parse(next);
    } catch (error) {
      if (absentId) return [];
      throw error;
    }
    if (absentId && !staged[absentId]) return [];
    const committed = this.read(work);
    unlinkSync(next);
    return Object.keys(committed).filter((id) => !staged[id]);
  }

  private path(work: string) {
    if (!workID.test(work)) throw invalid();
    return join(this.dir, work);
  }

  read(work: string): Record<string, LocalCopy> {
    const file = this.path(work);
    if (!this.available() || !regular(file)) return {};
    return this.parse(file);
  }

  private parse(file: string): Record<string, LocalCopy> {
    const copies = JSON.parse(readFileSync(file, "utf8"));
    if (!copies || typeof copies !== "object" || Array.isArray(copies) || Object.entries(copies).some(([id, value]) => {
      const copy = value as LocalCopy;
      return !fileID.test(id) || !copy || Object.keys(copy).sort().join(",") !== "birth,device,inode,sha256" ||
        ![copy.device, copy.inode, copy.birth].every((n) => typeof n === "string" && /^[1-9]\d*$/.test(n)) ||
        typeof copy.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(copy.sha256);
    })) throw invalid();
    return copies;
  }

  finishEmpty(work: string, prune: () => void): void {
    const file = this.path(work);
    if (!this.available() || !regular(file) || Object.keys(this.parse(file)).length || lstatSync(file + ".next", { throwIfNoEntry: false })) return;
    prune();
    unlinkSync(file);
  }

  set(work: string, id: string, proof?: LocalCopy, prune?: () => void) {
    const file = this.path(work);
    const copies = this.read(work);
    if (!fileID.test(id) || (proof && copies[id])) throw invalid();
    if (proof) copies[id] = proof;
    else delete copies[id];
    if (!this.available()) mkdirSync(this.dir, { mode: 0o700 });
    if (regular(file + ".next")) {
      try { this.parse(file + ".next"); } catch (error) {
        if (proof || Object.keys(copies).length) throw error;
        prune?.();
        unlinkSync(file);
        return;
      }
    }
    try { prune?.(); } finally { replace(file, JSON.stringify(copies), true); }
    if (!Object.keys(copies).length) unlinkSync(file);
  }

  retire(): boolean {
    let complete = true;
    try {
      if (!this.available()) return true;
      const works = new Set(readdirSync(this.dir).map((name) => name.replace(/\.next$/, "")));
      for (const work of works) {
        try {
          const file = this.path(work);
          const records = [file, file + ".next"].filter(regular);
          for (const record of records) this.parse(record);
          for (const record of records) unlinkSync(record);
        } catch { complete = false; }
      }
    } catch { return false; }
    return complete;
  }
}

export function noProofs(root: string): boolean {
  try {
    return lstatSync(root, { throwIfNoEntry: false })?.isDirectory() !== false && new Proofs(root).empty();
  } catch { return false; }
}

export function retireProofs(root: string): boolean {
  if (lstatSync(root, { throwIfNoEntry: false })?.isDirectory() === false) return false;
  return new Proofs(root).retire();
}
