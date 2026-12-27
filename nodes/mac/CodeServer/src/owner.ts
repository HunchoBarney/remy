import { lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const LOOK_AGAIN_MS = 100;

export const checkTaskFiles = (root: string) => {
  if (lstatSync(join(root, ".cleanup-pending"), { throwIfNoEntry: false })) throw new Error("Task files are not available yet.");
};

/**
 * Waits until no other helper works in this folder, then keeps it for as long as this process lives. What a helper
 * remembers is one file it reads at its start, and one that was told to end may still be writing it. The lock is an open
 * transaction on a file that never holds anything: the system ends it with the process, however that ends.
 */
export const own = async (baseDir: string, waiting: () => void): Promise<DatabaseSync> => {
  const folder = join(baseDir, "harness");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const lock = new DatabaseSync(join(folder, "helper-owner.sqlite"), { timeout: 0 });
  for (let told = false; ; told = true) {
    try {
      lock.exec("BEGIN EXCLUSIVE");
      break;
    } catch (error) {
      if ((error as { errcode?: number }).errcode !== 5) throw error;
      if (!told) waiting();
      await new Promise((done) => setTimeout(done, LOOK_AGAIN_MS));
    }
  }
  try {
    const files = join(folder, "files");
    mkdirSync(files, { recursive: true, mode: 0o700 });
    checkTaskFiles(files);
    return lock;
  } catch (error) {
    lock.close();
    throw error;
  }
};
