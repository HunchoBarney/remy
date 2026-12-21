import { realpathSync, statSync } from "node:fs";
import { isAbsolute, resolve, sep } from "node:path";
import { fail } from "./protocol.ts";

const canonical = (path: string) => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};

/** Folders a turn may run in: each `--allowed-root`, resolved through symlinks. */
export class AllowedRoots {
  private readonly roots: readonly string[];

  constructor(roots: readonly string[]) {
    this.roots = roots.map(canonical);
  }

  /** The real path of `cwd` when it is an existing folder inside an allowed root. */
  check(cwd: unknown): string {
    if (typeof cwd !== "string" || cwd.length === 0 || !isAbsolute(cwd)) {
      return fail("invalid", "cwd must be an absolute path.");
    }
    let real: string;
    try {
      real = realpathSync(cwd);
      if (!statSync(real).isDirectory()) throw new Error("not a directory");
    } catch {
      return fail("invalid", "cwd is not an existing folder.");
    }
    const inside = this.roots.some((root) => real === root || real.startsWith(root.endsWith(sep) ? root : root + sep));
    if (!inside) return fail("invalid", "cwd is outside the allowed roots.");
    return real;
  }
}
