import { activity, type ActivityItem, cardRef, instant, list, localDay, native, optional, PlanCache, proof, Refusal, REMY, startOfDay, text, Undos, when } from "./calendar.ts";
import type { Execute } from "./feed.ts";
import { fields } from "./json-fields.ts";
import type { Sql } from "./memory.ts";

/**
 * The Home window's tasks, brain side: Remy's own list in the home's SQLite
 * and the person's task apps through Composio. The Mac's Reminders stay on
 * the node, which merges both halves.
 */

/** One list of tasks. `id` is "remy" or "<app>:<native id>"; `default` is where a task goes when no list is named. */
export interface TaskList { id: string; name: string; source: string; account?: string; writable: boolean; default?: boolean }

/** One task; `due` is epoch ms, and an all-day due date is that day's midnight. */
export interface Task {
  id: string; list: string; title: string; due?: number; due_all_day?: boolean; done?: boolean; url?: string; notes?: string;
  priority?: "high" | "medium" | "low";
  /** Its subtasks, each also listed as a task of its own. */
  subtasks?: { id: string; title: string; done?: boolean }[];
  /** The links in its notes, with the app each one opens. */
  links?: { title: string; url: string; app: string }[];
  /** The parent task's id, as an app's read keeps it; it never goes to the window. */
  parent?: string;
}

/** A link in a task's notes: a Markdown link or a bare URL. */
const LINK = /\[([^\]\n]{1,200})\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>()"']+)/g;
const LINK_APPS: [RegExp, string][] = [
  [/^github\.com$/, "github"], [/^linear\.app$/, "linear"], [/(^|\.)figma\.com$/, "figma"], [/(^|\.)notion\.(so|site)$/, "notion"],
  [/^docs\.google\.com$/, "googledocs"], [/^drive\.google\.com$/, "googledrive"], [/^mail\.google\.com$/, "gmail"], [/^calendar\.google\.com$/, "googlecalendar"],
  [/^meet\.google\.com$/, "googlemeet"], [/(^|\.)slack\.com$/, "slack"], [/(^|\.)zoom\.us$/, "zoom"], [/(^|\.)atlassian\.net$/, "jira"],
];
const MAX_LINKS = 5;

/** The links in a task's notes, at most MAX_LINKS, each titled by its Markdown text or its site. */
export function links(notes: string | undefined): NonNullable<Task["links"]> {
  const found = new Map<string, NonNullable<Task["links"]>[number]>();
  for (const match of (notes ?? "").matchAll(LINK)) {
    const url = (match[2] ?? match[3]).replace(/[.,;:!?]+$/, "");
    let host: string;
    try { host = new URL(url).hostname.replace(/^www\./, ""); } catch { continue; }
    if (found.size >= MAX_LINKS || found.has(url)) continue;
    found.set(url, { title: match[1]?.trim() || host, url, app: LINK_APPS.find(([site]) => site.test(host))?.[1] ?? "web" });
  }
  return [...found.values()];
}

/**
 * A new or changed task's fields, as an app's write takes them. On an update, a `due` of null clears the due date
 * and an absent one keeps it; absent `notes` keep the app's own, which may be longer than the copy Remy read.
 */
type Change = Pick<Task, "title" | "due_all_day" | "notes"> & { due?: number | null };
type Update = Pick<Task, "id" | "list"> & Partial<Change>;

const DAY = 24 * 60 * 60 * 1000;
/** The action that takes back a task Remy added to its own list; the home runs it itself. */
export const REMY_DELETE_TASK = "REMY_DELETE_TASK";
/** At most this many of an app's lists are read. */
const MAX_LISTS = 10;
/** Who the person is in an app, which doesn't change: kept until the app is disconnected. */
const FOREVER = Number.POSITIVE_INFINITY;

/** Composio returns some apps' answers inside their own `data`. */
const unwrap = (value: unknown) => fields(value && typeof value === "object" && "data" in value ? value.data : value);

/** Todoist's 4 (urgent) to 1 (normal); Linear's 1 (urgent) to 4 (low), with 0 for none. */
const todoistPriority = (value: unknown): Task["priority"] => (value === 4 ? "high" : value === 3 ? "medium" : value === 2 ? "low" : undefined);
const linearPriority = (value: unknown): Task["priority"] => (value === 1 || value === 2 ? "high" : value === 3 ? "medium" : value === 4 ? "low" : undefined);

/** A due date as one of two fields: the day for an all-day date, the instant otherwise. */
const dueFields = (task: Partial<Change>, timeZone: string, day: string, time: string): Record<string, string> =>
  task.due === undefined || task.due === null ? {} : task.due_all_day ? { [day]: localDay(task.due, timeZone) } : { [time]: new Date(task.due).toISOString() };

const dueDay = (task: Partial<Change>, timeZone: string) => task.due_all_day && task.due != null ? localDay(task.due, timeZone) : null;

const due = (value: unknown, timeZone: string, allDay: boolean): Pick<Task, "due" | "due_all_day"> => {
  const at = instant(value, timeZone);
  return Number.isFinite(at) ? { due: at, ...(allDay ? { due_all_day: true } : {}) } : {};
};

/** How each task app is read and written through Composio; ids in and out are the app's native ones. An app without update can only complete. */
export const TASK_APPS: Record<string, {
  name: string;
  lists(run: Execute, cache: PlanCache): Promise<TaskList[]>;
  tasks(run: Execute, lists: TaskList[], since: number, timeZone: string, cache: PlanCache): Promise<Task[]>;
  create?(run: Execute, list: string, task: Change, timeZone: string, cache: PlanCache): Promise<{ url?: string }>;
  update?(run: Execute, list: string, id: string, task: Partial<Change>, timeZone: string): Promise<unknown>;
  complete(run: Execute, list: string, id: string, done: boolean): Promise<unknown>;
}> = {
  todoist: {
    name: "Todoist",
    async lists(run) {
      const data = unwrap(await run("TODOIST_GET_ALL_PROJECTS", { limit: 200 }));
      return list(data?.results ?? data?.projects ?? data).map((project) => ({
        id: `todoist:${project.id}`, name: String(project.name ?? "Todoist"), source: "todoist", writable: true,
        ...(project.inbox_project || project.is_inbox_project ? { default: true } : {}),
      }));
    },
    async tasks(run, _lists, since, timeZone) {
      const [open, done] = await Promise.all([
        run("TODOIST_GET_ALL_TASKS", { limit: 200 }),
        run("TODOIST_GET_COMPLETED_TASKS_BY_COMPLETION_DATE", { since: new Date(since).toISOString(), until: new Date(since + DAY).toISOString(), limit: 200 }),
      ]);
      const task = (item: Record<string, unknown>, finished: boolean): Task => {
        const { datetime, date } = fields(item.due);
        return {
          id: `todoist:${item.id}`, list: `todoist:${item.project_id}`, title: text(item.content, 300) ?? "(untitled)",
          ...due(datetime ?? date, timeZone, !datetime), ...(finished ? { done: true } : {}),
          ...(item.parent_id ? { parent: `todoist:${item.parent_id}` } : {}),
          ...optional({ notes: text(item.description, 2000), priority: todoistPriority(item.priority) }),
        };
      };
      const opened = unwrap(open);
      const closed = unwrap(done);
      return [...list(opened?.results ?? opened?.tasks ?? opened).map((item) => task(item, false)), ...list(closed?.items ?? closed?.tasks).map((item) => task(item, true))];
    },
    async create(run, project, task, timeZone) {
      await run("TODOIST_CREATE_TASK", { content: task.title, project_id: project, ...optional({ description: task.notes }), ...dueFields(task, timeZone, "due_date", "due_datetime") });
      return {};
    },
    update: (run, _project, id, task, timeZone) =>
      run("TODOIST_UPDATE_TASK", { task_id: id, ...optional({ content: task.title }), ...(task.notes === undefined ? {} : { description: task.notes }),
        ...(task.due === null ? { due_string: "no date" } : dueFields(task, timeZone, "due_date", "due_datetime")) }),
    complete: (run, _project, id, done) => run(done ? "TODOIST_CLOSE_TASK_V1" : "TODOIST_REOPEN_TASK2", { task_id: id }),
  },
  googletasks: {
    name: "Google Tasks",
    async lists(run) {
      const data = unwrap(await run("GOOGLETASKS_LIST_TASK_LISTS", { maxResults: 100 }));
      return list(data?.items ?? data?.task_lists).map((taskList, i) => ({
        id: `googletasks:${taskList.id}`, name: String(taskList.title ?? "Tasks"), source: "googletasks", writable: true, ...(i === 0 ? { default: true } : {}),
      }));
    },
    async tasks(run, lists, since, timeZone) {
      const read = await Promise.all(lists.slice(0, MAX_LISTS).map(async (taskList) => {
        const data = unwrap(await run("GOOGLETASKS_LIST_TASKS", { tasklist_id: native(taskList.id), showCompleted: true, showHidden: true, maxResults: 100 }));
        return list(data?.tasks ?? data?.items).filter((item) => !item.deleted && (item.status !== "completed" || instant(item.completed, timeZone) >= since))
          .map((item): Task => ({
            id: `googletasks:${item.id}`, list: taskList.id, title: text(item.title, 300) ?? "(untitled)",
            ...(item.due ? due(String(item.due).slice(0, 10), timeZone, true) : {}), ...(item.status === "completed" ? { done: true } : {}),
            ...(item.parent ? { parent: `googletasks:${item.parent}` } : {}),
            ...optional({ notes: text(item.notes, 2000), url: text(item.webViewLink) }),
          }));
      }));
      return read.flat();
    },
    async create(run, taskList, task, timeZone) {
      const data = unwrap(await run("GOOGLETASKS_INSERT_TASK", {
        tasklist_id: taskList, title: task.title, ...optional({ notes: task.notes }), ...(task.due === undefined || task.due === null ? {} : { due: localDay(task.due, timeZone) }),
      }));
      return { url: data.webViewLink as string | undefined };
    },
    async update(run, taskList, id, task, timeZone) {
      if (task.due === null) throw new Refusal("Google Tasks can't have its due date cleared from Remy; clear it in Google Tasks.");
      return run("GOOGLETASKS_PATCH_TASK", {
        tasklist_id: taskList, task_id: id, ...optional({ title: task.title }), ...(task.notes === undefined ? {} : { notes: task.notes }),
        ...(task.due === undefined ? {} : { due: localDay(task.due, timeZone) }),
      });
    },
    complete: (run, taskList, id, done) => run("GOOGLETASKS_PATCH_TASK", { tasklist_id: taskList, task_id: id, status: done ? "completed" : "needsAction" }),
  },
  linear: {
    name: "Linear",
    lists: async () => [{ id: "linear:me", name: "Assigned to me", source: "linear", writable: false }],
    async tasks(run, _lists, since, timeZone, cache) {
      const me = await cache.read("me:linear", async () => {
        const { user } = fields(await run("LINEAR_GET_CURRENT_USER", {}));
        return String(fields(user).id ?? "");
      }, FOREVER);
      if (!me) return [];
      const data = await run("LINEAR_LIST_LINEAR_ISSUES", { assignee_id: me, first: 100 });
      return list(fields(data).issues).filter((issue) => !issue.canceledAt && (!issue.completedAt || instant(issue.completedAt, timeZone) >= since))
        .map((issue) => ({
          id: `linear:${issue.id}`, list: "linear:me", title: text(issue.title, 300) ?? String(issue.identifier ?? "(untitled)"),
          ...(issue.dueDate ? due(issue.dueDate, timeZone, true) : {}), ...(issue.completedAt ? { done: true } : {}),
          ...optional({ url: text(issue.url), priority: linearPriority(issue.priority) }),
        }));
    },
    async complete(run, _list, id, done) {
      const found = fields(await run("LINEAR_GET_LINEAR_ISSUE", { issue_id: id }));
      const team = fields(fields(found.issue ?? found).team).id;
      if (!team) throw new Refusal("Linear didn't say which team that issue is in.");
      const data = fields(await run("LINEAR_LIST_LINEAR_STATES", { team_id: team, first: 100 }));
      const states = list(data?.states ?? data?.nodes ?? data?.items).sort((a, b) => Number(a.position ?? 0) - Number(b.position ?? 0));
      const state = done ? states.find((item) => item.type === "completed") : states.find((item) => item.type === "unstarted") ?? states.find((item) => item.type === "backlog");
      if (!state) throw new Refusal(`Linear has no ${done ? "done" : "to-do"} state for that team.`);
      return run("LINEAR_UPDATE_ISSUE", { issueId: id, stateId: state.id });
    },
  },
  asana: {
    name: "Asana",
    async lists(run, cache) {
      const mine = await cache.read("me:asana", async () => {
        const workspace = list(unwrap(await run("ASANA_GET_CURRENT_USER", {}))?.workspaces)[0]?.gid;
        if (!workspace) return { list: "", workspace: "" };
        const taskList = unwrap(await run("ASANA_GET_A_USER_TASK_LIST", { user_task_list_gid: "me", workspace: String(workspace) }));
        return { list: String(taskList?.gid ?? ""), workspace: String(workspace) };
      }, FOREVER);
      return mine.list ? [{ id: `asana:${mine.list}`, name: "My Tasks", source: "asana", writable: true, default: true }] : [];
    },
    async tasks(run, lists, since, timeZone) {
      const read = await Promise.all(lists.map(async (taskList) => list(unwrap(await run("ASANA_GET_TASKS_FOR_USER_TASK_LIST", {
        user_task_list_gid: native(taskList.id), completed_since: new Date(since).toISOString(), limit: 100,
        opt_fields: ["name", "completed", "completed_at", "due_on", "due_at", "notes", "permalink_url"],
      }))).map((item): Task => ({
        id: `asana:${item.gid}`, list: taskList.id, title: text(item.name, 300) ?? "(untitled)",
        ...(item.due_at ? due(item.due_at, timeZone, false) : item.due_on ? due(item.due_on, timeZone, true) : {}), ...(item.completed ? { done: true } : {}),
        ...optional({ notes: text(item.notes, 2000), url: text(item.permalink_url) }),
      }))));
      return read.flat();
    },
    async create(run, _list, task, timeZone, cache) {
      const { workspace } = await cache.read("me:asana", async () => ({ list: "", workspace: "" }), FOREVER);
      if (!workspace) throw new Refusal("Asana didn't say which workspace to add it to.");
      const data = unwrap(await run("ASANA_CREATE_A_TASK", { data: { name: task.title, assignee: "me", workspace, ...optional({ notes: task.notes }), ...dueFields(task, timeZone, "due_on", "due_at") } }));
      return { url: data.permalink_url as string | undefined };
    },
    update: (run, _list, id, task, timeZone) =>
      run("ASANA_UPDATE_A_TASK", { task_gid: id, data: { ...optional({ name: task.title }), ...(task.notes === undefined ? {} : { notes: task.notes }),
        ...(task.due === null ? { due_on: null, due_at: null } : dueFields(task, timeZone, "due_on", "due_at")) } }),
    complete: (run, _list, id, done) => run("ASANA_UPDATE_A_TASK", { task_gid: id, data: { completed: done } }),
  },
};

/** The task the window or the voice tool sent, checked; a refusal says what's missing. A null due clears it; notes given as "" clear them. */
/** A to-do a card adds, as Remy's list keeps it, for its Undo's unchanged check. */
export function madeTask(task: unknown): { title: string; due: number | null; notes: string | null } {
  const made = checked(task);
  return { title: made.title, due: made.due ?? null, notes: made.notes || null };
}

function checked(task: unknown): Update & Change;
function checked(task: unknown, update: true): Update;
function checked(task: unknown, update = false): Update {
  const given = (task && typeof task === "object" ? task : {}) as Record<string, unknown>;
  const title = text(given.title, 300);
  if (!title && !(update && given.title === undefined && given.due !== undefined)) throw new Refusal("A task needs a title.");
  const at = given.due === undefined || given.due === null ? undefined : Number(given.due);
  if (at !== undefined && !Number.isFinite(at)) throw new Refusal("That due date isn't a date.");
  return {
    id: String(given.id ?? ""), list: String(given.list || REMY), title,
    ...(given.due === null ? { due: null } : at !== undefined ? { due: at, ...(given.due_all_day === true ? { due_all_day: true } : {}) } : {}),
    ...(typeof given.notes === "string" || given.notes === null ? { notes: text(given.notes, 2000) ?? "" } : {}),
  };
}

/** Where a Composio write's receipt links: Linear's issue page verifies it; another app's link is shown but unverified. */
const receipt = (app: string, url: unknown): Pick<ActivityItem, "verified" | "proof"> =>
  app === "linear" ? proof(url, "Open issue") : { verified: false, ...(typeof url === "string" && /^https:\/\//.test(url) ? { proof: { label: "Open task", url } } : {}) };

/** Remy's own task list plus the connected task apps. Each app's reads are cached, and dropped on any write to that app. */
export class Tasks {
  readonly cache: PlanCache;

  private readonly undos: Undos;

  constructor(private readonly sql: Sql, private readonly now: () => number = Date.now, scope?: string) {
    this.cache = new PlanCache(sql, now, scope);
    this.undos = new Undos(sql, now);
    sql.exec(`CREATE TABLE IF NOT EXISTS remy_tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL, due INTEGER, due_all_day INTEGER NOT NULL, notes TEXT,
      priority TEXT, done_at INTEGER, at INTEGER NOT NULL, due_day TEXT)`);
    if (!sql.exec("SELECT 1 FROM pragma_table_info('remy_tasks') WHERE name = 'due_day'").toArray().length) sql.exec("ALTER TABLE remy_tasks ADD COLUMN due_day TEXT");
  }

  /** Remy's own list and every list of `apps` (the connected ones). Exactly one is the default: the first app's own default, else Remy's. */
  async lists(apps: string[], run?: Execute, strict = false): Promise<TaskList[]> {
    const read = run ? Object.keys(TASK_APPS).filter((app) => apps.includes(app)) : [];
    const found = (await Promise.all(read.map((app) => this.cache.read(`tasks:${app}:lists`, () => TASK_APPS[app].lists(run!, this.cache)).catch((error) => {
      if (strict) throw error;
      console.error(JSON.stringify({ event: "task_lists_failed", app, error: error instanceof Error ? error.name : "error" }));
      return [] as TaskList[];
    })))).flat();
    const chosen = found.find((taskList) => taskList.writable && taskList.default) ?? found.find((taskList) => taskList.writable);
    return [{ id: REMY, name: "Remy", source: REMY, writable: true }, ...found]
      .map(({ default: _, ...taskList }) => ({ ...taskList, ...(taskList.id === (chosen?.id ?? REMY) ? { default: true } : {}) }));
  }

  /** The lists, and their open tasks plus what was completed today in `timeZone`. An app that can't be read is left out, unless `strict`. */
  async get(apps: string[], run: Execute | undefined, timeZone: string, strict = false): Promise<{ lists: TaskList[]; tasks: Task[] }> {
    const current = this.cache.guard();
    const lists = await this.lists(apps, run, strict);
    current();
    const since = startOfDay(localDay(this.now(), timeZone), timeZone);
    const read = [...new Set(lists.map((taskList) => taskList.source))].filter((app) => app !== REMY);
    const found = await Promise.all(read.map((app) => this.cache.read(`tasks:${app}:tasks:${since}`,
      () => TASK_APPS[app].tasks(run!, lists.filter((taskList) => taskList.source === app), since, timeZone, this.cache)).catch((error) => {
      if (strict) throw error;
      console.error(JSON.stringify({ event: "tasks_failed", app, error: error instanceof Error ? error.name : "error" }));
      return [] as Task[];
    })));
    current();
    const own = this.sql.exec("SELECT * FROM remy_tasks WHERE done_at IS NULL OR done_at >= ? ORDER BY at", since).toArray().map((row): Task => ({
      id: String(row.id), list: REMY, title: String(row.title),
      ...(row.due === null ? {} : { due: typeof row.due_day === "string" ? startOfDay(row.due_day, timeZone) : Number(row.due), ...(Number(row.due_all_day) ? { due_all_day: true } : {}) }),
      ...(row.done_at === null ? {} : { done: true }),
      ...optional({ notes: row.notes as string | undefined, priority: row.priority as Task["priority"] }),
    }));
    const sorted = [...own, ...found.flat()].sort((a, b) => Number(!!a.done) - Number(!!b.done) || (a.due ?? Infinity) - (b.due ?? Infinity));
    const children = new Map<string, NonNullable<Task["subtasks"]>>();
    for (const task of sorted) if (task.parent) children.set(task.parent, [...(children.get(task.parent) ?? []), { id: task.id, title: task.title, ...(task.done ? { done: true } : {}) }]);
    const tasks = sorted.map(({ parent: _, ...task }): Task => {
      const linked = links(task.notes);
      return { ...task, ...(children.get(task.id) ? { subtasks: children.get(task.id) } : {}), ...(linked.length ? { links: linked } : {}) };
    });
    console.log(JSON.stringify({ event: "tasks_read", lists: lists.length, tasks: tasks.length, apps: read }));
    return { lists, tasks };
  }

  /** Where a spoken "add it to my tasks" goes: the writable list called `name`, else the default one. */
  async target(apps: string[], run?: Execute, name = ""): Promise<string> {
    const wanted = name.trim().toLowerCase();
    const lists = await this.lists(apps, run, true);
    if (!wanted) return lists.find((taskList) => taskList.default)?.id ?? REMY;
    const writable = lists.filter((taskList) => taskList.writable);
    const named = writable.find((taskList) => taskList.name.toLowerCase() === wanted) ?? writable.find((taskList) => taskList.name.toLowerCase().includes(wanted));
    if (!named) throw new Refusal(`There's no list called ${name.trim()}.`);
    return named.id;
  }

  async create(apps: string[], run: Execute | undefined, task: unknown, timeZone: string, dedupe = false): Promise<ActivityItem> {
    const made = checked(task);
    const said = `Added "${made.title}" to your tasks${made.due === undefined || made.due === null ? "" : ` for ${when(made.due, timeZone, made.due_all_day, this.now())}`}`;
    if (made.list === REMY) {
      const ref = cardRef(made.notes);
      const day = dueDay(made, timeZone);
      const there = dedupe && this.sql.exec("SELECT due, due_day, notes FROM remy_tasks WHERE done_at IS NULL AND lower(trim(title)) = lower(trim(?))", made.title).toArray()
        .some((row) => (row.due_day === null ? row.due === (made.due ?? null) : row.due_day === day) && (!ref || String(row.notes ?? "").includes(ref)));
      if (there) return activity({ app: REMY, text: `"${made.title}" is already in your tasks`, undoable: false, verified: true, existing: true });
      const id = "remy:" + crypto.randomUUID();
      this.sql.exec("INSERT INTO remy_tasks (id, title, due, due_all_day, notes, priority, done_at, at, due_day) VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?)",
        id, made.title, made.due ?? null, made.due_all_day ? 1 : 0, made.notes || null, this.now(), day);
      console.log(JSON.stringify({ event: "task_write", app: REMY, op: "create" }));
      const item = activity({ app: REMY, text: said, undoable: false, verified: true });
      this.undos.keep(item.id, { tool: REMY_DELETE_TASK, arguments: { id } });
      return item;
    }
    const app = await this.reachable(made.list, apps, run, true);
    const create = TASK_APPS[app].create;
    if (!create) throw new Refusal(`Remy can't add tasks to ${TASK_APPS[app].name}.`);
    const written = await create(run!, native(made.list), made, timeZone, this.cache);
    this.cache.drop(`tasks:${app}:tasks:`);
    console.log(JSON.stringify({ event: "task_write", app, op: "create" }));
    return activity({ app, text: said, undoable: false, ...receipt(app, written.url) });
  }

  /** Whether one of Remy's own tasks is still open and exactly as a card added it. */
  unchanged(id: string, made: { row?: string }): boolean {
    return made.row !== undefined && this.ownRow(id) === made.row;
  }

  /** One of Remy's own tasks exactly as stored, every column, for a card's Undo to compare against. */
  ownRow(id: string): string | undefined {
    const row = this.sql.exec("SELECT * FROM remy_tasks WHERE id = ?", id).toArray()[0];
    if (row?.due_day === null) delete row.due_day;
    return row ? JSON.stringify(row) : undefined;
  }

  /** Deletes one of Remy's own tasks; false if it had gone. */
  deleteOwn(id: string): boolean {
    const there = this.sql.exec("SELECT id FROM remy_tasks WHERE id = ?", id).toArray().length > 0;
    this.sql.exec("DELETE FROM remy_tasks WHERE id = ?", id);
    console.log(JSON.stringify({ event: "task_write", app: REMY, op: "delete" }));
    return there;
  }

  async update(apps: string[], run: Execute | undefined, task: unknown, timeZone: string): Promise<ActivityItem> {
    const changed = checked(task, true);
    const said = changed.title ? `Updated "${changed.title}"` : changed.due === null ? "Removed the due date" : "Updated the due date";
    if (changed.list === REMY) {
      if (!this.sql.exec("SELECT id FROM remy_tasks WHERE id = ?", changed.id).toArray().length) throw new Refusal("That task has gone; refresh your tasks.");
      if (changed.title !== undefined) this.sql.exec("UPDATE remy_tasks SET title = ? WHERE id = ?", changed.title, changed.id);
      if (changed.due !== undefined) this.sql.exec("UPDATE remy_tasks SET due = ?, due_all_day = ?, due_day = ? WHERE id = ?", changed.due, changed.due_all_day ? 1 : 0, dueDay(changed, timeZone), changed.id);
      if (changed.notes !== undefined) this.sql.exec("UPDATE remy_tasks SET notes = ? WHERE id = ?", changed.notes || null, changed.id);
      console.log(JSON.stringify({ event: "task_write", app: REMY, op: "update" }));
      return activity({ app: REMY, text: said, undoable: false, verified: true });
    }
    const app = await this.reachable(changed.list, apps, run, true);
    const update = TASK_APPS[app].update;
    if (!update || !changed.id.startsWith(`${app}:`)) throw new Refusal(`Remy can't change tasks in ${TASK_APPS[app].name}.`);
    const before = this.cache.values<Task[]>(`tasks:${app}:tasks:`).flat().find((cached) => cached.id === changed.id);
    const notes = before && (before.notes ?? "") === (changed.notes ?? "") ? undefined : changed.notes;
    await update(run!, native(changed.list), native(changed.id), { ...changed, notes }, timeZone);
    this.cache.drop(`tasks:${app}:tasks:`);
    console.log(JSON.stringify({ event: "task_write", app, op: "update" }));
    return activity({ app, text: said, undoable: false, ...receipt(app, (task as Task).url) });
  }

  /** Checks a task off, or back on; a list that can't be written to can still be completed. */
  async complete(apps: string[], run: Execute | undefined, task: unknown, done: boolean, timeZone: string): Promise<ActivityItem> {
    let given = (typeof task === "string" ? { id: task } : task && typeof task === "object" ? task : {}) as Partial<Task>;
    const id = String(given.id ?? "");
    if (typeof task === "string") {
      const source = id.split(":", 1)[0];
      if (Object.hasOwn(TASK_APPS, source)) {
        const found = (await this.get(apps.filter((app) => app === source), run, timeZone)).tasks.find((candidate) => candidate.id === id);
        if (!found) throw new Refusal("That task has gone; refresh your tasks.");
        given = found;
      }
    }
    const listed = String(given.list || REMY);
    if (listed === REMY) {
      const [saved] = this.sql.exec("UPDATE remy_tasks SET done_at = ? WHERE id = ? RETURNING title", done ? this.now() : null, id).toArray();
      if (!saved) throw new Refusal("That task has gone; refresh your tasks.");
      console.log(JSON.stringify({ event: "task_write", app: REMY, op: done ? "complete" : "reopen" }));
      return activity({ app: REMY, text: `${done ? "Checked off" : "Reopened"} "${saved.title}"`, undoable: false, verified: true });
    }
    const app = await this.reachable(listed, apps, run, false);
    if (!id.startsWith(`${app}:`)) throw new Refusal("That task isn't in that list.");
    const cachePrefix = `tasks:${app}:tasks:`;
    await TASK_APPS[app].complete(run!, native(listed), native(id), done);
    this.cache.drop(cachePrefix);
    if (typeof task === "string") {
      const updated = (await this.get([app], run, timeZone)).tasks.find((candidate) => candidate.id === id && candidate.list === listed);
      if (!updated || Boolean(updated.done) !== done) {
        this.cache.drop(cachePrefix);
        throw new Refusal("Couldn't confirm the task change. Refresh your tasks.");
      }
    }
    console.log(JSON.stringify({ event: "task_write", app, op: done ? "complete" : "reopen" }));
    const said = `${done ? "Checked off" : "Reopened"} "${text(given.title, 300) ?? "that task"}"`;
    return activity({ app, text: said, undoable: false, ...receipt(app, given.url) });
  }

  /** Forgets one app's cached reads, or every app's; `everything` also forgets who the person is there, for a disconnect. */
  invalidate(app?: string, everything = false): void {
    this.cache.drop(app ? `tasks:${app}:` : "tasks:");
    if (everything) this.cache.drop(app ? `me:${app}` : "me:");
  }

  private async reachable(listId: string, apps: string[], run: Execute | undefined, write: boolean): Promise<string> {
    const app = listId.split(":")[0];
    if (!TASK_APPS[app]) throw new Refusal("Remy can't reach that list.");
    if (!run || !apps.includes(app)) throw new Refusal(`Connect ${TASK_APPS[app].name} first.`);
    const found = (await this.lists(apps, run)).find((taskList) => taskList.id === listId);
    if (!found) throw new Refusal("That list has gone; refresh your tasks.");
    if (write && !found.writable) throw new Refusal(`You can't change "${found.name}" from Remy.`);
    return app;
  }
}
