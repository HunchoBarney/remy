import type { Project, ProjectDraft } from "../core-contract.ts";
import { CoreError, type CoreStore } from "./store.ts";

/** What an issue with no project's key starts with. */
export const PERSONAL = "TODO";
/** The most folders one project has. */
export const MAX_FOLDERS = 50;
const REPO = /^[\w.-]+\/[\w.-]+$/;

/** Refuses when work in `project` would start in another repository than the one he was shown. */
export function expectRepo(store: CoreStore, repo: string, project?: string): void {
  const object = project ? store.need("project", project) : undefined;
  if (object?.repos[0]?.repo.toLowerCase() === repo.toLowerCase()) return;
  throw new CoreError("conflict", `${object?.name ?? "This"} no longer starts in ${repo}. Check its repositories and try again.`, object && { kind: "project", object });
}

/** Refuses to put an agent that can't change code on an issue of a project that has some. */
export function expectCoder(store: CoreStore, issue: string, agent: string): void {
  const why = noCoder(store, issue, agent);
  if (why) throw new CoreError("refused", why);
}

export function noCoder(store: CoreStore, issue: string, agent: string): string | undefined {
  const { project: at } = store.need("issue", issue);
  const project = at ? store.need("project", at) : undefined;
  if (!project?.repos.length && !project?.folders.length) return;
  const who = store.need("agent", agent);
  if (who.read_only || (who.tools !== "all" && !who.tools.includes("code"))) return `${who.name} can't write code, so it can't take ${issue}. Give it to Remy or a coding bot.`;
}

/** Where `project` is on `runner`: a folder it lists now, or else one it had, which it can say is gone. Never one that is known to have another repository than `repo`. */
export function folderOn(store: CoreStore, runner: string, project?: Project, repo?: string): string | undefined {
  const listed = new Map(store.need("runner", runner).folders?.map((one) => [one.folder, one]));
  const at = ({ folder, repo }: Project["folders"][number]) => (listed.get(folder)?.repo ?? repo)?.toLowerCase();
  const here = project?.folders.filter((folder) => folder.runner === runner && (!repo || !at(folder) || at(folder) === repo.toLowerCase())) ?? [];
  const rank = (folder: Project["folders"][number]) => (listed.has(folder.folder) ? 2 : 0) + (repo && at(folder) ? 1 : 0);
  return here.sort((a, b) => rank(b) - rank(a))[0]?.folder;
}

/** A folder `runner` lists for the first time joins the project with its repository, or gets a project of its own. */
export function placeFolder(store: CoreStore, createProject: (draft: ProjectDraft) => Project,
  runner: string, { folder, name, repo }: { folder: string; name: string; repo?: string }): void {
  const projects = store.all("project");
  if (projects.some(({ folders }) => folders.some((known) => known.runner === runner && known.folder === folder))) return;
  const at = repo && REPO.test(repo) ? repo : undefined;
  const place = { runner, folder, name, ...(at ? { repo: at } : {}) };
  const same = (one: string, other: string) => one.toLowerCase() === other.toLowerCase();
  const found = projects.filter(({ repos }) => at && repos.some(({ repo }) => same(repo, at))).sort((a, b) => Number(Boolean(a.archived)) - Number(Boolean(b.archived)))[0];
  if (found && found.folders.length >= MAX_FOLDERS) return;
  if (found) store.set("project", found, { folders: [...found.folders, place] });
  else createProject({ name: name.slice(0, 80), repos: at ? [{ repo: at }] : [], folders: [place] });
}

/** `runner` is gone for good, and its folders with it. */
export function dropFolders(store: CoreStore, runner: string): void {
  store.forgetFolders(runner);
  for (const project of store.all("project")) {
    const left = project.folders.filter((folder) => folder.runner !== runner);
    if (left.length < project.folders.length) store.set("project", project, { folders: left });
  }
}

/** He decides where these folders are from now on. A folder is in one project: putting it in another takes it out of the one before. */
export function moveFolders(store: CoreStore, to: string | undefined, folders: Project["folders"]): void {
  for (const { runner, folder } of folders) store.firstSeen(runner, folder);
  for (const project of folders.length ? store.all("project") : []) {
    const left = project.folders.filter((known) => !folders.some(({ runner, folder }) => runner === known.runner && folder === known.folder));
    if (project.id !== to && left.length < project.folders.length) store.set("project", project, { folders: left });
  }
}

/** The key prefix he chose, or one made from the name, with a number added while another project has it. */
export function projectPrefix(store: CoreStore, from: string, chosen: boolean): string {
  const taken = new Set([PERSONAL, ...store.all("project").map((project) => project.prefix)]);
  if (chosen) {
    if (taken.has(from)) throw new CoreError("invalid", `Another project already uses ${from}.`);
    return from;
  }
  const letters = (from.normalize("NFKD").toUpperCase().match(/[A-Z][A-Z0-9]+/)?.[0] ?? "").slice(0, 5);
  const base = letters.length > 1 ? letters : "WORK";
  for (let n = 1; ; n++) {
    const prefix = n === 1 ? base : `${base}${n}`;
    if (!taken.has(prefix)) return prefix;
  }
}
