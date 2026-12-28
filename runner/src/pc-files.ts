import { createHash, randomInt } from "node:crypto";
import { lstatSync, readdirSync, rmdirSync, unlinkSync, type BigIntStats } from "node:fs";
import { basename, dirname, join } from "node:path";
import { FileStore } from "./files.ts";
import type { Journal } from "./journal.ts";
import { download, identity, inspect, unconfirmed, type LocalCopy } from "./pc-copy.ts";
import { Proofs } from "./retire-proofs.ts";
import type { Identity } from "./proc.ts";
import { checkRunId } from "./protocol.ts";

function entries(path: string): string[] {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return [];
  if (!info.isDirectory()) throw unconfirmed();
  return readdirSync(path);
}

function sameDirectory(path: string, before: BigIntStats) {
  const now = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return now?.isDirectory() && before.dev > 0n && before.ino > 0n && before.birthtimeNs > 0n &&
    now.dev === before.dev && now.ino === before.ino && now.birthtimeNs === before.birthtimeNs;
}

const proofWorkspace = /^run_[0-9a-f-]{36}$/;
const place = (run: Journal) => run.saved.spec.workspace ?? run.id;
const partOf = (name: string, id: string) => name.startsWith(id + ".") && /^\.\d+\.\d+$/.test(name.slice(id.length));

export class PcFiles extends FileStore {
  private readonly proofs: Proofs;
  private readonly runs: Map<string, Journal>;
  private readonly active = new Map<string, () => void>();
  private readonly checked = new Map<string, LocalCopy>();
  protected override readonly reading = new Set<{ id: string }>();

  constructor(root: string, ask: ConstructorParameters<typeof FileStore>[1], runs: Map<string, Journal>) {
    super(root, ask);
    this.runs = runs;
    this.proofs = new Proofs(dirname(root));
    let works: string[];
    try { works = this.proofs.works(); } catch { return; }
    for (const work of works) {
      try {
        for (const id of this.proofs.discardRetry(work)) this.checkProof(work, id);
        this.proofs.finishEmpty(work, () => this.prune(work));
        for (const id of this.proofs.discardStage(work)) this.checkProof(work, id);
      } catch { continue; }
    }
  }

  protected override readonly currentFiles = {
    prepare: (runId: string, id: string, path: string) => {
      this.checked.delete(path);
      const run = this.runs.get(runId);
      if (!run || !/^fil_[0-9a-f-]{36}$/.test(id) || dirname(path) !== join(this.root, place(run), id)) throw unconfirmed();
      for (const folder of [this.root, dirname(dirname(path)), dirname(path)]) {
        if (lstatSync(folder, { throwIfNoEntry: false })?.isDirectory() === false) throw unconfirmed();
      }
      if (lstatSync(path, { throwIfNoEntry: false })?.isFile() === false) throw unconfirmed();
    },
    checked: (_run: string, path: string, info: BigIntStats, sha256: string) => {
      this.checked.set(path, identity(info, sha256));
      this.checkProof(basename(dirname(dirname(path))), basename(dirname(path)));
    },
    afterFetch: (path: string) => {
      try { this.prune(basename(dirname(dirname(path))), basename(dirname(path))); } catch { return; }
    },
    recheck: (runId: string, id: string) => {
      const run = this.runs.get(runId);
      if (run) this.checkProof(place(run), id);
    },
    has: (path: string, bytes?: Buffer) => {
      const proof = this.checked.get(path);
      if (!proof) return false;
      try {
        if (inspect(path, proof) !== "same") {
          this.checkProof(basename(dirname(dirname(path))), basename(dirname(path)));
          return false;
        }
        return !bytes || createHash("sha256").update(bytes).digest("hex") === proof.sha256;
      } catch { return false; }
    },
  };

  protected override startCopy = (runId: string, id: string, coming: string, path: string, as?: Identity) => {
    const run = this.runs.get(runId)!;
    const folder = dirname(path);
    if (this.active.has(folder)) throw unconfirmed();
    if (this.proofs.read(place(run))[id]) this.reconcile(place(run), id, "restart");
    if (lstatSync(coming, { throwIfNoEntry: false })) coming = coming.slice(0, coming.lastIndexOf(".") + 1) + randomInt(2 ** 40);
    const copy = download(run, id, coming, path, as);
    this.active.set(folder, copy.close);
    return {
      append: copy.append,
      publish: () => { this.checked.set(path, copy.publish()); },
      close: () => {
        if (this.active.get(folder) === copy.close) this.active.delete(folder);
        copy.close();
      },
    };
  };

  private prune(work: string, id?: string, retry?: "child" | "both"): void {
    if (!proofWorkspace.test(work) || (id !== undefined && !/^fil_[0-9a-f-]{36}$/.test(id))) return;
    const folder = join(this.root, work);
    const root = lstatSync(this.root, { bigint: true, throwIfNoEntry: false });
    if (!root?.isDirectory()) return;
    const parent = lstatSync(folder, { bigint: true, throwIfNoEntry: false });
    if (!parent?.isDirectory()) return;
    if (id) {
      const dir = join(folder, id);
      if (this.active.has(dir)) return;
      const before = lstatSync(dir, { bigint: true, throwIfNoEntry: false });
      if (before?.isDirectory() && !readdirSync(dir).length) {
        if (readdirSync(folder).some((name) => partOf(name, id))) return;
        try { rmdirSync(dir); } catch (error) {
          if (!retry || this.active.has(dir) || !sameDirectory(this.root, root) || !sameDirectory(folder, parent) ||
            !sameDirectory(dir, before) || readdirSync(dir).length) throw error;
          rmdirSync(dir);
        }
      }
    }
    const active = () => [...this.active.keys()].some((path) => dirname(path) === folder);
    if (active() || readdirSync(folder).length) return;
    try { rmdirSync(folder); } catch (error) {
      if (retry !== "both" || active() || !sameDirectory(this.root, root) || !sameDirectory(folder, parent) ||
        readdirSync(folder).length) throw error;
      rmdirSync(folder);
    }
  }

  private checkProof(work: string, id: string): void {
    try {
      entries(this.root);
      this.reconcile(work, id, "check");
    } catch { return; }
  }

  private reconcile(work: string, id: string, mode: "check" | "restart" | "remove" | "retire") {
    const remove = mode === "remove" || mode === "retire";
    if (!/^[\w-]+$/.test(work) || !/^fil_[0-9a-f-]{36}$/.test(id)) throw unconfirmed();
    if (mode === "remove" && !proofWorkspace.test(work)) {
      const legacy = join(this.root, checkRunId(work));
      if (!lstatSync(legacy).isDirectory() || readdirSync(legacy).some((name) => name.toLowerCase().split(".", 1)[0] === id)) throw unconfirmed();
      return;
    }
    const proof = this.proofs.read(work)[id];
    if (!proof && mode === "check") {
      this.proofs.discardStage(work);
      return;
    }
    const folder = join(this.root, work);
    const dir = join(folder, id);
    const names = entries(folder);
    const parts = names.filter((name) => partOf(name, id));
    const found = names.includes(id) || parts.length > 0;
    const paths = [...parts.map((name) => join(folder, name)), ...entries(dir).map((name) => join(dir, name))];
    if (!proof && mode !== "retire") this.proofs.discardStage(work, paths.length ? undefined : id);
    let outstanding = false;
    for (const path of paths) {
      if (proof && inspect(path, proof) === "same") {
        if (mode === "check") return;
        if (!remove && dirname(path) === dir) throw unconfirmed();
        unlinkSync(path);
      } else outstanding = true;
    }
    if (proof && mode !== "retire") {
      this.proofs.set(work, id, undefined, mode === "restart" ? undefined : () => this.prune(work, id, "child"));
    } else if (remove) {
      if (proof || found) this.prune(work, id, proof ? "child" : "both");
      this.proofs.finishEmpty(work, () => this.prune(work));
    }
    if (remove && outstanding) throw unconfirmed();
  }

  protected override forgetCopies = (ids: readonly string[]) => {
    for (const read of this.reading) if (ids.includes(read.id)) this.reading.delete(read);
    for (const path of this.checked.keys()) if (ids.includes(basename(dirname(path)))) this.checked.delete(path);
    let pending = false;
    for (const [path, close] of this.active) {
      if (!ids.includes(basename(path))) continue;
      try {
        close();
        this.active.delete(path);
      } catch { pending = true; }
    }
    try {
      const works = new Set([...entries(this.root), ...this.proofs.works()]);
      for (const id of ids) for (const work of works) {
        try { this.reconcile(work, id, "remove"); } catch { pending = true; }
      }
    } catch { pending = true; }
    if (pending) throw unconfirmed();
  };

  pruneRun(run: Journal): void {
    for (const { files } of [run.saved.spec, ...(run.saved.said ?? [])]) {
      for (const { id } of files ?? []) {
        try { this.prune(place(run), id); } catch { continue; }
      }
    }
  }

  override clear(work = ""): void {
    for (const path of this.checked.keys()) if (!work || basename(dirname(dirname(path))) === work) this.checked.delete(path);
    let works: string[] = [];
    try {
      entries(this.root);
      works = work ? [work] : this.proofs.works();
    } catch {
      if (work) return;
    }
    for (const place of works) {
      let ids: string[];
      try { ids = Object.keys(this.proofs.read(place)); } catch { continue; }
      for (const id of ids) {
        try { this.reconcile(place, id, work ? "remove" : "retire"); } catch { continue; }
      }
      if (!ids.length) {
        try { this.proofs.finishEmpty(place, () => this.prune(place)); } catch { continue; }
      }
    }
    for (const run of this.runs.values()) if (!work || place(run) === work) this.pruneRun(run);
    if (!work) {
      const active = new Set([...this.active.keys()].map((dir) => basename(dirname(dir))));
      if (!this.proofs.retire(active)) throw unconfirmed();
    }
  }
}
