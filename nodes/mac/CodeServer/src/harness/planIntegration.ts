import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configEnv, isWorktree, SAFE_CONFIG, zeroSplit, type Git } from "./git.ts";
import { projectIdOf, refuse, repositoryAt } from "./projects.ts";
import type { Task } from "./state.ts";

interface FinishedBuilder {
  readonly task: Task;
  readonly checkout: { readonly threadId: string; readonly turnId: string; readonly folder: string; readonly head: string | null };
}

const unavailable = () => refuse("unknownBase", "Both finished tasks and their original commits must be available in the same project.");
const unsupported = () => refuse("unsupportedIntegration", "Only separate edits to existing regular files can be combined.");
const full = (id: unknown): id is string => typeof id === "string" && /^[a-f0-9]{40}$/.test(id);

function source(builder: FinishedBuilder) {
  const { task, checkout } = builder;
  if (!task?.threadId || !task.turnId || !task.repository || task.outcome !== "completed" || !task.ready || !task.launched ||
      task.mode !== "workspaceWrite" ||
      task.includeUncommitted || task.copied || task.lfs || !isWorktree(task) || !full(task.baseCommit) ||
      checkout?.threadId !== task.threadId || checkout.turnId !== task.turnId || !full(checkout.head) ||
      checkout.folder !== task.projectId + "." + task.repository) return unavailable();
  return { threadId: task.threadId, turnId: task.turnId, head: checkout.head };
}

interface FileEntry {
  readonly mode: string;
  readonly oid: string;
}

function snapshot(text: string) {
  const files = new Map<string, FileEntry>();
  const names = new Set<string>();
  let directory: string | undefined;
  for (const record of zeroSplit(text)) {
    const match = /^(100644 blob|100755 blob|040000 tree) ([a-f0-9]{40})\t([ -~]+)$/.exec(record);
    if (!match) return unsupported();
    const [, kind, oid, path] = match as [string, string, string, string];
    if (directory && !path.startsWith(directory + "/")) return unsupported();
    const key = path.toLowerCase();
    if (names.has(key) || path.includes("\\") || key.split("/").some((name) => ["", ".", "..", ".git"].includes(name))) return unsupported();
    names.add(key);
    directory = kind === "040000 tree" ? path : undefined;
    if (!directory) files.set(path, { mode: kind.slice(0, 6), oid });
  }
  if (directory) return unsupported();
  return files;
}

function combined(base: Map<string, FileEntry>, left: Map<string, FileEntry>, right: Map<string, FileEntry>) {
  if (left.size !== base.size || right.size !== base.size) return unsupported();
  const entries = [];
  let first = false, second = false;
  for (const [path, original] of base) {
    const a = left.get(path), b = right.get(path);
    if (!a || !b || a.mode !== original.mode || b.mode !== original.mode) return unsupported();
    if (a.oid !== original.oid && b.oid !== original.oid) return refuse("overlappingChanges", "Both tasks changed the same file. Combine their changes first.");
    if (a.oid !== b.oid) {
      if (path.split("/").at(-1)?.toLowerCase() === ".gitattributes") return unsupported();
      if (a.oid !== original.oid) first = true;
      else second = true;
    }
    const oid = a.oid !== original.oid ? a.oid : b.oid;
    entries.push(original.mode + " " + oid + "\t" + path);
  }
  if (!first || !second) return unsupported();
  return entries.join("\0") + "\0";
}

export async function combinePlanRevisions(git: Git, builders: readonly FinishedBuilder[]) {
  const [left, right] = builders;
  if (builders.length !== 2 || !left || !right) return unavailable();
  const a = source(left), b = source(right);
  const { commonDir, projectId, repository, baseCommit: start } = left.task;
  if (a.threadId === b.threadId || a.head === b.head || right.task.commonDir !== commonDir || right.task.repository !== repository ||
      right.task.projectId !== projectId || right.task.baseCommit !== start || projectIdOf(commonDir) !== projectId) return unavailable();
  const objects = join(commonDir, "objects");
  const original = () => repositoryAt(commonDir) === repository && realpathSync(objects) === objects;
  if (!original() || existsSync(join(objects, "info", "alternates")) || existsSync(join(commonDir, "info", "grafts")) ||
      existsSync(join(commonDir, "shallow"))) return unavailable();

  const scratch = mkdtempSync(join(tmpdir(), "remy-integration-"));
  try {
    const env = {
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", ...configEnv(SAFE_CONFIG),
      GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "",
    };
    const replacements = ["--git-dir", commonDir, "for-each-ref", "--count=1", "--format=%(refname)", "refs/replace"];
    if (await git.line(scratch, replacements, { env })) return unavailable();
    await git.run(scratch, ["init", "--bare", "--template=", "--object-format=sha1", "."], { env });
    const run = (args: string[], input = "", extra: NodeJS.ProcessEnv = {}) =>
      git.line(scratch, ["--git-dir", scratch, ...args], { env: { ...env, GIT_OBJECT_DIRECTORY: objects, ...extra }, input });
    const types = (ids: string[]) => run(["cat-file", "--batch-check=%(objecttype)"], ids.join("\n") + "\n");
    const ids = [start, a.head, b.head];
    if (await types(ids) !== "commit\ncommit\ncommit" || await run(["merge-base", "--all", a.head, b.head]) !== start) return unavailable();
    const treeAt = async (id: string) => snapshot(await run(["ls-tree", "-rzt", id]));
    const base = await treeAt(start), leftTree = await treeAt(a.head), rightTree = await treeAt(b.head);
    const index = combined(base, leftTree, rightTree);
    const blobs = new Set([...base.values(), ...leftTree.values(), ...rightTree.values()].map(({ oid }) => oid));
    if (await types([...blobs]) !== Array(blobs.size).fill("blob").join("\n")) return unavailable();
    await run(["update-index", "-z", "--index-info"], index);
    const tree = await run(["write-tree"]);
    const date = await run(["log", "-1", "--format=%ct", "--no-walk=sorted", a.head, b.head]);
    const name = "Remy", email = "integration@example.invalid", timestamp = "@" + date + " +0000";
    const commit = await run(["commit-tree", tree, "-p", a.head, "-p", b.head], "Combine plan inputs for testing\n", {
      GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_AUTHOR_DATE: timestamp,
      GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email, GIT_COMMITTER_DATE: timestamp,
    });
    if (!full(commit) || !original()) return unavailable();
    return { folder: projectId + "." + repository, start, parents: [a, b] as const, commit };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
