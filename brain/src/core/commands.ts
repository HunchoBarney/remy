import { z } from "zod";
import type { CoreCommand, CoreFile, CoreInbound, CoreKind, CoreQuery, Run } from "../core-contract.ts";
import { runNow } from "./agents.ts";
import { MAX_FILE, MAX_FILES } from "./files.ts";
import { CoreError } from "./store.ts";
import { MAX_GOAL, MAX_PIECES, MAX_PIECE_WORDS } from "./plans.ts";
import { retryFolder, retryPolicy } from "./subscription.ts";
import { deleteProject, expectFolder } from "./projects.ts";
import { isActive, isOpen, MAX_FOLDERS, MAX_TOLD, MAX_WORDS, type Work } from "./work.ts";

/** The most a contact's picture may take, as a data URL. */
const MAX_PHOTO = 120_000;
/** A real day, with or without its year. */
function isBirthday(text: string): boolean {
  const [, year, month, day] = /^(\d{4}|-)-(\d\d)-(\d\d)$/.exec(text) ?? [];
  if (!day) return false;
  const at = new Date(Date.UTC(2000, Number(month) - 1, Number(day)));
  if (year !== "-") at.setUTCFullYear(Number(year), Number(month) - 1, Number(day));
  return at.getUTCMonth() === Number(month) - 1 && at.getUTCDate() === Number(day);
}

/** A request's or result's id is its run's and the runner's key for it. */
const id = z.string().min(1).max(120);
const line = (max: number) => z.string().trim().min(1).max(max).regex(/^[^\p{Cc}]+$/u);
const words = z.string().trim().min(1).max(MAX_WORDS);
const expect = z.number().int().nonnegative().optional();
const on = z.literal(true);
const when = z.number().int().nonnegative().optional();
const url = z.url({ protocol: /^https?$/ }).max(2000);
const repo = z.string().max(140).regex(/^[\w.-]+\/[\w.-]+$/);

const script = z.string().trim().min(1).max(4000);
const effort = z.enum(["low", "medium", "high"]);

const link = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.enum(["thread", "run"]), id }),
  z.strictObject({ kind: z.literal("pull_request"), url, title: line(300).optional(), 
    state: z.enum(["draft", "open", "merged", "closed"]).optional(), checks: z.enum(["pending", "passing", "failing"]).optional(), head: z.string().regex(/^[0-9a-f]{7,64}$/).optional() }),
  z.strictObject({ kind: z.literal("mail"), account: line(200), thread: z.string().regex(/^[\w-]{1,128}$/), title: line(300).optional() }),
  z.strictObject({ kind: z.literal("url"), url, title: line(300).optional() }),
]);
const about = z.strictObject({ kind: z.enum(["mail", "event", "thread", "issue", "agent"]), id: line(800), label: z.string().trim().max(500), account: line(200).optional() });
/** Where a window says his spoken words go. */
const talk = z.union([id, about]).nullable().optional();
const issue = z.strictObject({
  title: line(300),
  body: z.string().max(64_000).optional(),
  state: z.enum(["backlog", "todo", "in_progress", "in_review", "done", "canceled"]).optional(),
  priority: z.enum(["none", "low", "medium", "high", "urgent"]).optional(),
  labels: z.array(line(40)).max(20).optional(),
  assignee: z.union([z.literal("me"), z.strictObject({ agent: id })]).optional(),
  project: id.optional(),
  parent: id.optional(),
  blocked_by: z.array(id).max(50).optional(),
  links: z.array(link).max(100).optional(),
  due: z.number().int().nonnegative().optional(),
  due_day: z.iso.date().optional(),
});
const imported = issue.omit({ parent: true, blocked_by: true }).extend({
  source: z.strictObject({ app: line(80), id: line(200), url: url.optional() }),
  key: z.string().regex(/^[A-Z][A-Z0-9]{1,9}-[1-9]\d{0,8}$/).optional(),
  parent: line(200).optional(),
  blocked_by: z.array(line(200)).max(50).optional(),
  created_at: when, updated_at: when, closed_at: when,
  comments: z.array(z.strictObject({ from: z.enum(["me", "agent", "other"]), name: line(80).optional(), text: words, at: z.number().int().nonnegative() })).max(200).optional(),
});
/** As another app has it, untrimmed, and longer than a thread here takes: `importThread` makes it fit. */
const long = z.string().max(1_000_000);
const importedThread = z.strictObject({
  source: imported.shape.source,
  title: long,
  project: id.optional(),
  issue: id.optional(),
  created_at: z.number().int().nonnegative(),
  messages: z.array(z.strictObject({ id: z.string().max(200).regex(/^\P{Cs}+$/u), from: z.enum(["me", "agent", "other"]).optional(), name: line(80).optional(), text: long.min(1), at: z.number().int().nonnegative() })).max(200),
});
const agent = z.strictObject({
  name: line(48),
  avatar: z.number().int().min(0).max(99).optional(),
  instructions: z.string().trim().max(8000),
  tools: z.union([z.literal("all"), z.array(z.enum(["web", "memory", "mail", "calendar", "tasks", "apps", "issues", "agents", "code", "app"])).max(20)]).optional(),
  connections: z.union([z.literal("all"), z.array(z.strictObject({ app: line(80), key: id.optional(), access: z.enum(["read", "write"]) })).max(100)]).optional(),
  model: line(80).optional(),
  effort: effort.optional(),
  project: id.optional(),
  runner: id.optional(),
  schedule: z.strictObject({ minute: z.number().int().min(0).max(1439), days: z.array(z.number().int().min(0).max(6)).min(1).max(7).optional(), time_zone: line(80).refine((zone) => { try { return Boolean(new Intl.DateTimeFormat("en-US", { timeZone: zone })); } catch { return false; } }) }).optional(),
  ask_first: on.optional(),
  ask_always: on.optional(),
  read_only: on.optional(),
  glance: on.optional(),
});
/** A folder's id or name as its device sent it (runners.ts). */
const device = z.string().trim().min(1).max(500);
const project = z.strictObject({
  name: line(80),
  prefix: z.string().regex(/^[A-Z][A-Z0-9]{1,9}$/).optional(),
  repos: z.array(z.strictObject({ repo, default_branch: line(200).optional(), setup: script.optional(), checks: z.array(z.strictObject({ name: line(80), command: script })).max(20).optional() })).max(50).optional(),
  folders: z.array(z.strictObject({ runner: id, folder: device, name: device, repo: repo.optional() })).max(MAX_FOLDERS).optional(),
});
const values = (value: z.ZodType<string>) => z.array(z.strictObject({ value, label: line(40).optional() })).max(30);
const lines = (max: number) => z.string().trim().min(1).max(max).regex(/^[^\p{Cc}\n\t]*(?:[\n\t][^\p{Cc}\n\t]*)*$/u);
const contact = z.strictObject({
  name: z.string().trim().max(200).regex(/^[^\p{Cc}]*$/u),
  title: line(200).optional(),
  company: line(200).optional(),
  emails: values(z.string().trim().max(254).regex(/^[^\s@,;:<>"()[\]\\]+@[^\s@,;:<>"()[\]\\]+\.[^\s@,;:<>"()[\]\\]+$/)).optional(),
  phones: values(line(60).regex(/\d/)).optional(),
  birthday: z.string().refine(isBirthday).optional(),
  address: lines(500).optional(),
  notes: lines(4000).optional(),
  accounts: z.array(line(300)).max(20).optional(),
  photo: z.string().max(MAX_PHOTO).regex(/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/).optional(),
});
const piece = z.string().regex(/^[\w-]{1,40}$/);
const fileId = z.string().regex(/^fil_[0-9a-f-]{36}$/);
const files = z.array(fileId).min(1).max(MAX_FILES);
export const planPiece = z.strictObject({ files: files.optional(), id: piece, title: line(120), text: z.string().trim().min(1).max(MAX_PIECE_WORDS), agent: id, runner: id, after: z.array(piece).max(MAX_PIECES) });
const thread = z.strictObject({ title: line(200), agent: id, project: id, issue: id, runner: id, base: line(200), read_only: on, model: line(80), effort, pinned: on, archived: on });
/** Every field optional, and null to clear it. */
const patch = <T extends z.ZodRawShape>(shape: z.ZodObject<T>) =>
  z.strictObject(Object.fromEntries(Object.entries(shape.shape).map(([key, field]) => [key, (field as z.ZodType).nullable().optional()])));

const create = z.strictObject({ op: z.literal("thread.create"), title: line(200).optional(), about: about.optional(), agent: id.optional(), project: id.optional(), issue: id.optional(), runner: id.optional(), repo: line(140).optional(), text: words.optional(),
    base: line(200).optional(), include_uncommitted: on.optional(), read_only: on.optional(), model: line(80).optional(), effort: effort.optional() });
const send = z.strictObject({ op: z.literal("thread.send"), thread: id, text: words, queue: on.optional() });
/** What he may say with files, which may be nothing. Only he sends files, so agents don't get these. */
const beside = { text: z.string().trim().max(MAX_WORDS), files };

const changes = z.discriminatedUnion("op", [
  create,
  z.strictObject({ op: z.literal("thread.update"), thread: id, expect, set: patch(thread) }),
  z.strictObject({ op: z.literal("thread.delete"), thread: id, helpers: on.optional() }),
  send,
  z.strictObject({ op: z.literal("issue.create"), issue }),
  z.strictObject({ op: z.literal("issue.update"), issue: id, expect, was: when, set: patch(issue) }),
  z.strictObject({ op: z.literal("issue.comment"), issue: id, text: words }),
  z.strictObject({ op: z.literal("issue.delete"), issue: id, expect }),
  z.strictObject({ op: z.literal("agent.create"), agent }),
  z.strictObject({ op: z.literal("agent.update"), agent: id, expect, set: patch(agent.extend({ paused: on })) }),
  z.strictObject({ op: z.literal("agent.delete"), agent: id }),
  z.strictObject({ op: z.literal("agent.run"), agent: id }),
  z.strictObject({ op: z.literal("project.create"), project }),
  z.strictObject({ op: z.literal("project.update"), project: id, expect, set: patch(project.extend({ archived: on })) }),
  z.strictObject({ op: z.literal("project.delete"), project: id, everything: on.optional() }),
]);
/** What a person can change besides starting and stopping work, by its `op`. Agents get these as tools (tools/work.ts). */
export const changeSchema = (op: string) => changes.options.find((option) => option.shape.op.value === op)!;

const command = z.union([
  changes,
  create.extend(beside),
  create.extend({ project: id, runner: id, expect_folder: device.nullable(), text: words }),
  create.extend({ ...beside, project: id, runner: id, expect_folder: device.nullable() }),
  create.extend({ issue: id, agent: id, text: words, expect_issue: z.strictObject({
    title: z.string().max(300), body_revision: z.number().int().positive().nullable(), assignee: issue.shape.assignee.unwrap().nullable(), instructions: z.string().max(8000),
  }) }),
  send.extend(beside),
  z.strictObject({ op: z.literal("thread.retry"), thread: id, review: z.string().regex(/^[0-9a-f]{64}$/), model: line(80).optional() }),
  z.strictObject({ op: z.literal("issue.comment"), issue: id, text: words, post: z.strictObject({ discussion: z.number().int().nonnegative(), id: z.uuid() }) }),
  z.strictObject({ op: z.literal("file.put"), file: fileId, name: line(200).regex(/^[^/\\]+$/), type: z.string().max(100).regex(/^[\w.+-]+\/[\w.+-]+$/), size: z.number().int().min(1).max(MAX_FILE * 100), at: z.number().int().nonnegative(), data: z.base64().min(1).max(700_000) }),
  z.strictObject({ op: z.literal("file.delete"), file: fileId }),
  z.strictObject({ op: z.literal("issue.comment.update"), issue: id, comment: id, seq: z.number().int().positive(), was: z.string().min(1).max(MAX_WORDS), text: words.nullable() }),
  z.strictObject({ op: z.literal("issue.remind"), issue: id, at: z.number().int().nonnegative().max(8.64e15).nullable(), was: when }),
  z.strictObject({ op: z.literal("issue.import"), issues: z.array(imported).min(1).max(100) }),
  z.strictObject({ op: z.literal("thread.import"), threads: z.array(importedThread).min(1).max(100).refine((threads) => threads.reduce((sum, { messages }) => sum + messages.length, 0) <= 1000) }),
  z.strictObject({ op: z.literal("contact.create"), contact }),
  z.strictObject({ op: z.literal("contact.update"), contact: id, expect, set: patch(contact) }),
  z.strictObject({ op: z.literal("contact.delete"), contact: id, expect }),
  z.strictObject({ op: z.literal("contact.restore"), contact: id, was: contact }),
  z.strictObject({ op: z.literal("run.tell"), project: id, runs: z.array(id).min(1).max(MAX_TOLD), text: words }),
  z.strictObject({ op: z.literal("plan.manual"), project: id, goal: z.string().trim().min(1).max(MAX_GOAL), pieces: z.array(planPiece.omit({ files: true })).min(1).max(MAX_PIECES) }),
  z.strictObject({ op: z.literal("plan.create"), project: id, goal: z.string().trim().min(1).max(MAX_GOAL), files: files.optional() }),
  z.strictObject({ op: z.literal("plan.draft"), plan: id, expect, text: words.optional() }),
  z.strictObject({ op: z.literal("plan.update"), plan: id, expect, pieces: z.array(planPiece).min(1).max(MAX_PIECES) }),
  z.strictObject({ op: z.literal("plan.start"), plan: id, expect: z.number().int().nonnegative() }),
  z.strictObject({ op: z.literal("plan.go"), plan: id, piece }),
  z.strictObject({ op: z.literal("plan.rename"), plan: id, expect, title: line(200) }),
  z.strictObject({ op: z.literal("plan.delete"), plan: id, everything: on.optional() }),
  z.strictObject({ op: z.literal("pull.merge"), thread: id, url }),
  z.strictObject({ op: z.literal("run.stop"), project: id, scope: z.array(z.strictObject({ id, revision: z.number().int().nonnegative(), picked: on.optional() })).min(2).max(24) }),
  z.strictObject({ op: z.literal("run.stop"), run: id }),
  z.strictObject({ op: z.literal("run.stop"), thread: id }),
  z.strictObject({ op: z.literal("run.stop"), all: on }),
  z.strictObject({ op: z.literal("request.answer"), request: id, yes: z.boolean(), text: z.string().max(MAX_WORDS).regex(/\S/).optional() }),
  z.strictObject({ op: z.literal("request.answer"), request: id, answers: z.record(id, z.array(words).max(20)) }),
]);

const count = z.number().int().nonnegative();
const kind = z.enum(["project", "agent", "thread", "run", "issue", "request", "result", "runner", "instruction", "contact", "plan", "file"]) satisfies z.ZodType<CoreKind>;
const query = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("open") }),
  z.strictObject({ op: z.literal("sync"), revision: count }),
  z.strictObject({
    op: z.literal("list"), kind, state: z.array(line(20)).max(10).optional(), project: z.string().max(80).optional(), agent: id.optional(), thread: id.optional(),
    parent: id.optional(), issue: id.optional(), ready: on.optional(), archived: on.optional(), about: line(800).optional(), text: line(200).optional(), cursor: line(200).optional(), limit: count.max(200).optional(),
  }),
  z.strictObject({ op: z.literal("read"), kind, id }),
  z.strictObject({ op: z.literal("events"), log: id, run: id.optional(), before: count.optional(), after: count.optional(), limit: count.max(200).optional() }),
]) satisfies z.ZodType<CoreQuery>;

export const inbound = z.discriminatedUnion("type", [
  z.object({ type: z.literal("core.get"), id, query }),
  z.object({ type: z.literal("core.change"), id, key: z.string().min(8).max(80), command: command as unknown as z.ZodType<CoreCommand> }),
  z.object({ type: z.literal("core.watch"), id, logs: z.array(id).max(8), talk, aim: id.optional() }),
]) satisfies z.ZodType<Exclude<CoreInbound, { type: "core.fetch" }>>;

/** What a command made or touched, and the runs its Stop is still waiting for. */
export interface Outcome { made?: string; next?: number; unconfirmed?: string[]; imported?: { issue: string; new: boolean }[]; imported_threads?: { thread: string; new: boolean }[] }

/** Refuses to send what its agent can't be given, so nothing he added is left out without a word. */
const expectFit = (work: Work, { runner }: Run, files: readonly CoreFile[]) => {
  const why = work.files.unfit(runner, files);
  if (why) throw new CoreError("refused", why);
};

function stopPicked(work: Work, { project, scope }: Extract<CoreCommand, { op: "run.stop"; project: string }>): Outcome {
  const { store } = work;
  const picked = scope.filter((one) => one.picked).map((one) => one.id);
  const expected = new Map(scope.map((one) => [one.id, one]));
  if (picked.length < 2 || expected.size !== scope.length) throw new CoreError("invalid", "Choose at least two different workers.");
  const changed = new CoreError("conflict", "The work changed. Check who’s running and choose again.");
  if (store.need("project", project).archived) throw changed;
  const affected = new Map<string, Run>();
  for (const id of picked) {
    const run = store.get("run", id);
    if (!run || run.state !== "running" || !run.sent) throw changed;
    affected.set(id, run);
    for (const child of work.under(id)) if (isActive(child)) affected.set(child.id, child);
  }
  if (expected.size !== affected.size) throw changed;
  const asking = new Set(store.all("request", { state: ["open"] }).map((request) => request.run));
  for (const run of affected.values()) {
    if (expected.get(run.id)?.revision !== run.revision || store.need("thread", run.thread).project !== project ||
      run.stopping || run.lost || run.merge || run.scheduled || run.state === "needs_you" || asking.has(run.id) ||
      (!run.sent && run.state !== "queued") || (run.sent && !store.get("runner", run.runner ?? "")?.online)) throw changed;
  }
  return { unconfirmed: work.stopRuns(picked, true).map((run) => run.id) };
}

/** `run`: the agent's run that asks, when it isn't him. */
export function apply(work: Work, command: CoreCommand, run?: Run, from: "me" | "agent" = "me"): Outcome {
  switch (command.op) {
    case "thread.create": {
      const busy = command.issue && command.text !== undefined ? work.worker(command.issue) : undefined;
      if (busy) throw new CoreError("conflict", `Someone is already working on ${command.issue}.`, { kind: "thread", object: work.store.need("thread", busy.thread) });
      const seen = command.expect_issue;
      if (seen) {
        const current = work.store.need("issue", command.issue!);
        if (current.title !== seen.title || (current.body_revision ?? null) !== seen.body_revision || JSON.stringify(current.assignee ?? null) !== JSON.stringify(seen.assignee))
          throw new CoreError("refused", "The issue changed. Check it and try again.");
        if (work.agent(command.agent!).instructions !== seen.instructions)
          throw new CoreError("refused", "The bot’s instructions changed. Check them and try again.");
      }
      if (command.expect_folder !== undefined) expectFolder(work.store, command.project!, command.runner!, command.expect_folder);
      if (command.repo) work.expectRepo(command.repo, command.project ?? (command.issue && work.store.need("issue", command.issue).project));
      const { id: made, title } = work.createThread({ ...command, text: command.text || work.files.name(command.files) });
      if (command.text !== undefined) {
        const files = work.files.claim(command.files, made);
        const said = work.say(made, command.text, "me", undefined, undefined, from === "me", undefined, files);
        expectFit(work, work.startRun(made, { text: command.text, said, ...(command.issue || !command.text ? { title } : {}) }), files);
      }
      return { made };
    }
    case "thread.update": return { made: work.updateThread(command.thread, command.set, command.expect).id };
    case "thread.delete": work.deleteThread(command.thread, command.helpers); return {};
    case "thread.retry": {
      const { thread, review } = command;
      const place = work.store.need("thread", thread);
      const { workspace, runner, project } = place;
      const mac = workspace && work.store.get("runner", workspace.runner);
      if (run || from !== "me" || !mac?.online || mac.kind !== "mac" || mac.codex !== "managed" || (runner && mac.id !== runner) || work.activeRuns(thread).length)
        throw new CoreError("refused", "Open the idle task on its connected Mac and review the waiting messages again.");
      if (!work.reviewers.has(mac.id)) throw new CoreError("refused", "Update Remy on this Mac and review the waiting messages again.");
      const folder = retryFolder(work.store, place, mac.id);
      if (!folder || !project || !workspace) throw new CoreError("refused", "Review the waiting messages in their original project folder on the Mac.");
      const agent = work.agent(place.agent);
      const model = command.model;
      if (model && (place.model || agent.model)) throw new CoreError("refused", "This task has a required model. Use that model to retry.");
      const piece = work.plans.retryPiece(place, folder);
      if (typeof piece === "string") throw new CoreError("refused", piece);
      const made = work.startRun(thread, { runner: mac.id, retry: true, title: "Retry the waiting messages reviewed on this Mac" });
      work.reviews.set(made.id, { runner: mac.id, review, project, workspace: workspace.id, folder, policy: retryPolicy(place, agent), model, piece: !!piece });
      return { made: made.id };
    }
    case "thread.send": {
      const going = command.queue ? undefined : work.taker(command.thread);
      const files = work.files.claim(command.files, command.thread);
      const said = work.say(command.thread, command.text, "me", going, undefined, from === "me", undefined, files);
      if (going) work.steer(going, command.text, said, files);
      expectFit(work, going ?? work.startRun(command.thread, { text: command.text, title: command.text || work.files.name(command.files), said }), files);
      return { made: command.thread };
    }
    case "thread.import": return { imported_threads: command.threads.map((thread) => work.importThread(thread)) };
    case "run.tell": return { made: work.tell(command.project, command.runs, command.text).id };
    case "plan.manual": {
      if (run || from !== "me") throw new CoreError("refused", "Only you can make a plan.");
      return { made: work.plans.manual(command.project, command.goal, command.pieces).id };
    }
    case "plan.create": return { made: work.plans.create(command.project, command.goal, command.files).id };
    case "plan.draft": return { made: work.plans.draft(command.plan, command.text, command.expect).id };
    case "plan.update": return { made: work.plans.update(command.plan, command.pieces, command.expect).id };
    case "plan.start": return { made: work.plans.start(command.plan, command.expect).id };
    case "plan.go": return { made: work.plans.go(command.plan, command.piece).id };
    case "plan.rename": return { made: work.plans.rename(command.plan, command.title, command.expect).id };
    case "plan.delete": work.plans.remove(command.plan, command.everything); return {};
    case "file.put": return { next: work.files.put(command) };
    case "file.delete": work.files.remove(command.file); return {};
    case "pull.merge": return { made: work.merge(command.thread, command.url).id };
    case "run.stop": {
      if ("scope" in command) return stopPicked(work, command);
      /** A thread's finished runs count too: what they started may still be going. */
      const runs = "run" in command ? [command.run] : "thread" in command ? work.stopsWith(command.thread) : work.activeRuns().map((run) => run.id);
      return { unconfirmed: work.stopRuns(runs, "run" in command || undefined).map((run) => run.id) };
    }
    case "issue.create": return { made: work.createIssue(command.issue, undefined, from).id };
    case "issue.update": {
      if (command.was !== undefined) {
        const issue = work.store.need("issue", command.issue);
        if (!isOpen(issue) || issue.remind_at !== command.was) throw new CoreError("conflict", "That reminder has already changed.", { kind: "issue", object: issue });
      }
      return { made: work.updateIssue(command.issue, command.set, command.expect, from).id };
    }
    case "issue.comment": work.comment(command.issue, command.text, from, run, command.post); return { made: command.issue };
    case "issue.comment.update":
      if (run || from !== "me") throw new CoreError("refused", "Only you can change your comments.");
      work.updateComment(command.issue, command.seq, command.comment, command.was, command.text);
      return {};
    case "issue.remind": return { made: work.remind(command.issue, command.at, command.was).id };
    case "issue.import": return { imported: command.issues.map((issue) => work.importIssue(issue)) };
    case "issue.delete": work.deleteIssue(command.issue, command.expect); return {};
    case "request.answer": return { made: work.answer(command.request, "yes" in command ? { yes: command.yes, text: command.text } : { answers: command.answers }).id };
    case "agent.create": return { made: work.createAgent(command.agent).id };
    case "agent.update": {
      const updated = work.updateAgent(command.agent, command.set, command.expect);
      if (updated.kind === "bot" && ("runner" in command.set || command.set.schedule || command.set.paused === null)) work.requireBot(updated);
      return { made: updated.id };
    }
    case "agent.delete": work.deleteAgent(command.agent); return {};
    case "agent.run": return { made: runNow(work, command.agent) };
    case "project.create": return { made: work.createProject(command.project).id };
    case "project.update": return { made: work.updateProject(command.project, command.set, command.expect).id };
    case "project.delete": deleteProject(work, command.project, command.everything); return {};
    case "contact.create": return { made: work.createContact(command.contact).id };
    case "contact.update": return { made: work.updateContact(command.contact, command.set, command.expect).id };
    case "contact.delete": work.deleteContact(command.contact, command.expect); return {};
    case "contact.restore": return { made: work.restoreContact(command.contact, command.was).id };
  }
}
