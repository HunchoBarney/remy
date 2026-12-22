import { readFileSync, renameSync, writeFileSync } from "node:fs";

const quoted = (name: string) => `"${name.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;

/**
 * Settings that outrank a repository's own, for Git here and in T3. A repository can have files pass
 * through a program of its choosing, which would run outside a task's sandbox. Every such program is
 * switched off here by name; only Git LFS, found on this Mac, keeps working. Git reads this file each
 * time it starts, so a name added while T3 runs counts at once.
 */
export class Programs {
  readonly file: string;
  private readonly lfs: string | undefined;
  private readonly names = new Set<string>();

  constructor(file: string, lfs: string | undefined) {
    this.file = file;
    this.lfs = lfs;
    // T3 can look at an earlier task's folder before anything here does.
    try {
      for (const name of JSON.parse(/^# (\[.*\])$/m.exec(readFileSync(file, "utf8"))?.[1] ?? "[]")) this.names.add(name);
    } catch {}
    this.write();
  }

  /** Whether a program (`filter.<name>`, or Git LFS's own `lfs.extension.<name>`) stays off. */
  off(name: string) {
    return name !== "filter.lfs" || this.lfs === undefined;
  }

  add(names: readonly string[]) {
    const size = this.names.size;
    for (const name of names) this.names.add(name);
    if (this.names.size > size) this.write();
  }

  private write() {
    const names = [...this.names].filter((name) => this.off(name));
    const command = (action: string) => quoted(`'${this.lfs!.replaceAll("'", "'\\''")}' ${action}`);
    const text = [
      `# ${JSON.stringify(names)}`,
      ...names.map((name) => {
        const dot = name.indexOf(".");
        return `[${name.slice(0, dot)} ${quoted(name.slice(dot + 1))}]\n\tclean =\n\tsmudge =\n\tprocess =\n\trequired = false`;
      }),
      ...(this.lfs === undefined
        ? []
        : [`[filter "lfs"]\n\tclean = ${command("clean -- %f")}\n\tsmudge = ${command("smudge -- %f")}\n\tprocess = ${command("filter-process")}\n\trequired = true`]),
      "",
    ].join("\n");
    writeFileSync(`${this.file}.next`, text, { mode: 0o600 });
    renameSync(`${this.file}.next`, this.file);
  }
}
