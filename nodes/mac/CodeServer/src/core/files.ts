import { createHash } from "node:crypto";
import { linkSync, mkdirSync, readdirSync, rmSync, type BigIntStats } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import { download, identity, inspectCopy, reconcileCopies, type LocalCopy } from "./localCopies.ts";
import type { Journal } from "./journal.ts";
import { checkTaskFiles } from "../owner.ts";
import type { ChatAttachment, ChatAttachmentId } from "@t3tools/contracts";
import { FileStore } from "../../../../../runner/src/files.ts";
import type { FileRef } from "../../../../../runner/src/protocol.ts";

const ENDS: Record<string, string> = { "image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp" };
/** T3 takes only its own kind of name, so of the Brain's id for a file this much stays. */
const uuidOf = (id: string) => /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.exec(id)?.[0];

/** The files he sent to this computer's tasks. T3 shows a model only pictures in a folder of its own, so each is there too, under a name that leads back to it. */
export class SentFiles extends FileStore {
  private readonly shown: string;
  private readonly journal: (id: string) => Journal | undefined;

  constructor({ root, shown, ask, journal }: { journal: (id: string) => Journal | undefined; root: string; shown: string; ask: ConstructorParameters<typeof FileStore>[1] }) {
    super(root, ask);
    this.shown = shown;
    this.journal = journal;
    this.startCopy = (runId, id, coming, path) => {
      const run = journal(runId);
      if (!run) throw new Error("The task is no longer available.");
      const copy = download(run, id, coming, path, this.checkAccess);
      return { ...copy, publish: () => { this.checked.set(path, { proof: copy.publish(), run }); } };
    };
  }

  reconcile(journal: Journal, ids?: readonly string[]) {
    reconcileCopies(journal, this.root, this.shown, ids);
  }

  private readonly checked = new Map<string, { proof: LocalCopy; run: Journal | undefined }>();
  protected override readonly currentFiles = {
    prepare: (runId: string, id: string, path: string) => {
      this.checked.delete(path);
      this.currentFiles.recheck(runId, id);
    },
    recheck: (runId: string, id: string) => {
      const run = this.journal(runId);
      if (run?.saved.localCopies?.[id]) this.reconcile(run, [id]);
    },
    checked: (runId: string, path: string, info: BigIntStats, sha256: string) => {
      this.checked.set(path, { proof: identity(info, sha256), run: this.journal(runId) });
    },
    has: (path: string, bytes?: Buffer) => {
      const checked = this.checked.get(path);
      if (!checked) return false;
      const { proof, run } = checked;
      let same = false;
      try {
        same = bytes ? createHash("sha256").update(bytes).digest("hex") === proof.sha256 : inspectCopy(path, proof) === "same";
        if (same) return true;
        const id = basename(dirname(path));
        if (run?.saved.localCopies?.[id]) this.reconcile(run, [id]);
        return false;
      } catch {
        return false;
      } finally {
        if (!same) this.checked.delete(path);
      }
    },
  };
  protected override checkAccess = () => checkTaskFiles(this.root);

  /** The pictures that came with these words, for T3 to show the model. The agent opens every other file by its path. */
  attach(threadId: string, text: string): ChatAttachment[] {
    const attachments = this.pictures(text).flatMap<ChatAttachment>(({ path, id, type, bytes }) => {
      const uuid = uuidOf(id);
      if (!uuid) return [];
      const name = `${threadId}-${uuid}`;
      this.checkAccess();
      mkdirSync(this.shown, { recursive: true });
      const link = join(this.shown, name + ENDS[type]);
      const proof = this.checked.get(path)?.proof;
      if (!proof || !this.currentFiles.has(path)) return [];
      this.checkAccess();
      try {
        linkSync(path, link);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      if (inspectCopy(link, proof) !== "same") return [];
      this.checkAccess();
      return [{ type: "image", id: name as ChatAttachmentId, name: basename(path), mimeType: type, sizeBytes: bytes.length }];
    });
    this.checkAccess();
    return attachments;
  }

  override clear(work = ""): void {
    for (const path of this.checked.keys()) if (!work || basename(dirname(dirname(path))) === work) this.checked.delete(path);
    super.clear(work);
  }

  override forget(ids: readonly string[]): void {
    for (const path of this.checked.keys()) if (ids.includes(basename(dirname(path)))) this.checked.delete(path);
    super.forget(ids);
    const gone = ids.flatMap((id) => uuidOf(id) ?? []);
    let names: string[] = [];
    try {
      names = readdirSync(this.shown);
    } catch {
      // T3 was never given one.
    }
    for (const name of names) if (gone.some((uuid) => basename(name, extname(name)).endsWith(`-${uuid}`))) rmSync(join(this.shown, name), { force: true });
  }
}

interface Words {
  readonly text: string;
  readonly files?: readonly FileRef[] | undefined;
}

/** His words for one run, with where on this computer the files he sent along are. */
export class Brought {
  private readonly store: SentFiles;
  private readonly runId: string;
  private readonly work: string;
  private readonly there = new Map<string, string>();
  private fetching: AbortController | undefined;

  constructor(store: SentFiles, runId: string, work: string) {
    this.store = store;
    this.runId = runId;
    this.work = work;
  }

  /** Waits until all of them are here. `late`: the work began already, and one that can't be stored doesn't end it. */
  async bring({ text, files }: Words, late = true): Promise<string> {
    const { signal } = (this.fetching = new AbortController());
    try {
      return await this.store.bring({ runId: this.runId, work: this.work, text, files, late, signal });
    } finally {
      this.fetching = undefined;
    }
  }

  /** The same, or undefined when that took time, in which anything may have changed. `key` is the Brain's name for these words. */
  async whole(key: string, said: Words): Promise<string | undefined> {
    if (!said.files) return said.text;
    const here = this.there.get(key);
    if (here === undefined) this.there.set(key, await this.bring(said, key !== this.runId));
    return here;
  }

  /** He removed some of them, so his words have to say that. */
  removed() {
    this.there.clear();
  }

  stop() {
    this.fetching?.abort();
  }
}
