import { linkSync, lstatSync, mkdirSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { basename, extname, join } from "node:path";
import type { ChatAttachment, ChatAttachmentId } from "@t3tools/contracts";
import { FileStore } from "../../../../../runner/src/files.ts";
import type { FileRef } from "../../../../../runner/src/protocol.ts";

const ENDS: Record<string, string> = { "image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp" };
/** T3 takes only its own kind of name, so of the Brain's id for a file this much stays. */
const uuidOf = (id: string) => /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.exec(id)?.[0];

const entries = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isDirectory() ? readdirSync(path, { withFileTypes: true }) : [];

/** The files he sent to this computer's tasks. T3 shows a model only pictures in a folder of its own, so each is there too, under a name that leads back to it. */
export class SentFiles extends FileStore {
  private readonly copies: string;
  private readonly shown: string;

  constructor({ root, shown, ask }: { root: string; shown: string; ask: ConstructorParameters<typeof FileStore>[1] }) {
    super(root, ask);
    this.copies = root;
    this.shown = shown;
  }

  /** The pictures that came with these words, for T3 to show the model. The agent opens every other file by its path. */
  attach(threadId: string, text: string): ChatAttachment[] {
    return this.pictures(text).flatMap(({ path, id, type, bytes }) => {
      const uuid = uuidOf(id);
      if (!uuid) return [];
      const name = `${threadId}-${uuid}`;
      mkdirSync(this.shown, { recursive: true });
      try {
        linkSync(path, join(this.shown, name + ENDS[type]));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      return [{ type: "image", id: name as ChatAttachmentId, name: basename(path), mimeType: type, sizeBytes: bytes.length }];
    });
  }

  override forget(ids: readonly string[]): void {
    const links = entries(this.shown).filter((entry) => entry.isFile() && Object.values(ENDS).includes(extname(entry.name)));
    for (const work of entries(this.copies)) {
      if (!work.isDirectory() || !/^run_[0-9a-f-]{36}$/.test(work.name)) continue;
      const folder = join(this.copies, work.name);
      const files = entries(folder);
      for (const entry of files) {
        const path = join(folder, entry.name);
        const partial = /^(fil_[0-9a-f-]{36})\.\d+\.\d+$/.exec(entry.name);
        if (entry.isFile() && partial && ids.includes(partial[1]!)) unlinkSync(path);
        if (!entry.isDirectory() || !ids.includes(entry.name)) continue;
        const contents = entries(path);
        if (contents.length === 1 && contents[0]!.isFile()) {
          const copy = join(path, contents[0]!.name);
          const uuid = uuidOf(entry.name);
          const source = lstatSync(copy, { bigint: true });
          for (const { name } of links) {
            if (!uuid || !basename(name, extname(name)).endsWith("-" + uuid)) continue;
            const link = join(this.shown, name);
            const image = lstatSync(link, { bigint: true, throwIfNoEntry: false });
            if (image?.isFile() && image.dev === source.dev && image.ino === source.ino) unlinkSync(link);
          }
          unlinkSync(copy);
        }
        if (!readdirSync(path).length) rmdirSync(path);
      }
      if (files.length && !readdirSync(folder).length) rmdirSync(folder);
    }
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
