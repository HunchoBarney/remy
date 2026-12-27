import { closeSync, constants, fstatSync, fsyncSync, ftruncateSync, lstatSync, openSync, readFileSync, readSync, renameSync, writeSync, type BigIntStats } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Saved } from "./journal.ts";

export class StaleJournal extends Error {}

const blocked = () => new Error("The task record is unavailable.");
const safe = constants.O_NOFOLLOW | constants.O_NONBLOCK;
const single = (info: BigIntStats) => info.isFile() && info.nlink === 1n && Number(info.uid) === process.getuid?.();
const stage = (info: BigIntStats) => single(info) && (info.mode & 0o7777n) === 0o600n;

export function readJournal(folder: string) {
  if (!lstatSync(dirname(folder)).isDirectory() || !lstatSync(folder).isDirectory()) throw blocked();
  const path = join(folder, "run.json");
  const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!info) return;
  if (!single(info)) throw blocked();
  const fd = openSync(path, constants.O_RDONLY | safe);
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!single(opened) || opened.ino !== info.ino || opened.dev !== info.dev) throw blocked();
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

function helperWrite(bytes: Buffer, original: Buffer, saved: Saved, folder: string) {
  if (saved.spec?.runId !== basename(folder) || !Number.isSafeInteger(saved.at)) return false;
  const head = Buffer.from(JSON.stringify({ at: saved.at, spec: { runId: saved.spec.runId } }).slice(0, -2));
  if (bytes.length < head.length) return false;
  if (original.subarray(0, bytes.length).equals(bytes)) return true;
  return bytes.subarray(0, head.length).equals(head) && [",", "}"].includes(bytes.toString("utf8", head.length, head.length + 1));
}

function contents(fd: number, length: number) {
  const bytes = Buffer.alloc(length);
  if (readSync(fd, bytes, 0, length, 0) !== length) throw blocked();
  return bytes;
}

function current(bytes: Buffer | undefined, before: string | undefined) {
  if (!bytes || !before) return !bytes && !before;
  if (bytes.toString() === before) return true;
  try {
    return JSON.stringify(JSON.parse(bytes.toString())) === before;
  } catch {
    return false;
  }
}

export function writeJournal(folder: string, before: string | undefined, saved: Saved, flush: boolean) {
  const original = readJournal(folder);
  if (!current(original, before)) throw new StaleJournal("The task record has changed.");
  const data = Buffer.from(JSON.stringify(saved));
  const path = join(folder, "run.json.next");
  const existing = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (existing && (!original || !stage(existing))) throw blocked();
  const fd = openSync(path, safe | constants.O_RDWR | (existing ? 0 : constants.O_CREAT | constants.O_EXCL), 0o600);
  try {
    const opened = fstatSync(fd, { bigint: true });
    const same = (info: BigIntStats) => info.ino === opened.ino && info.dev === opened.dev && stage(info);
    const unchanged = () => {
      const record = readJournal(folder);
      return same(lstatSync(path, { bigint: true })) && (original ? !!record?.equals(original) : !record);
    };
    if (!stage(opened) || (existing && !same(existing))) throw blocked();
    let offset = 0;
    if (existing && original) {
      const prefix = contents(fd, Math.min(Number(opened.size), Math.max(data.length, original.length) + 1));
      if (!unchanged() || fstatSync(fd, { bigint: true }).ctimeNs !== opened.ctimeNs) throw blocked();
      if (data.subarray(0, prefix.length).equals(prefix)) offset = prefix.length;
      else if (helperWrite(prefix, original, saved, folder)) ftruncateSync(fd, 0);
      else throw blocked();
    }
    while (offset < data.length) {
      const n = writeSync(fd, data, offset, data.length - offset, offset);
      if (!n) throw blocked();
      offset += n;
    }
    if (flush) fsyncSync(fd);
    if (fstatSync(fd).size !== data.length || !contents(fd, data.length).equals(data) || !unchanged()) throw blocked();
    renameSync(path, join(folder, "run.json"));
  } finally {
    closeSync(fd);
  }
  return data.toString();
}
