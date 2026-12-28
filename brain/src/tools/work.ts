import type { Tool } from "@openai/agents";
import { z } from "zod";
import { jsonTool as tool, object } from "./shared.ts";
import { instant, when } from "../calendar.ts";
import type { Agent, CoreCommand, CoreObjects, Issue, Run, Runner, Thread } from "../core-contract.ts";
import type { Ask } from "../core/agents.ts";
import { apply, changeSchema } from "../core/commands.ts";
import { CONNECT, DEVICE_ONLY, deviceProblem, folderProblem } from "../core/subscription.ts";
import type { Core } from "../core/core.ts";
import { covers, may } from "../core/grants.ts";
import { MAX_DEPTH } from "../core/runners.ts";
import { CoreError, type CoreStore } from "../core/store.ts";
import { BRAIN_RUNNER, isActive, REMY_AGENT, speaker, type Work } from "../core/work.ts";
import { isCallQuestion } from "../phone/record.ts";
import { untrusted } from "../untrusted.ts";

/** An action on Remy's own record that waits for his yes; its arguments are the CoreCommand. */
export const REMY_CORE = "REMY_CORE";
/** Helpers one piece of work may have going, and may start in all. */
const MAX_GOING = 24;
const MAX_STARTED = 200;

/** Who is asking: an agent, in one of its runs. Chat has no run: what it starts stands on its own. */
export interface Asker { agent: Agent; run?: Run; readOnly?: boolean }

/** For Chat, which doesn't hear back from what it starts. */
export const CHAT_WORK_GUIDE = `Work: for anything longer than a quick answer, or work on code, use start_work. Each piece goes on in its own thread, which he can open, even with the app closed, and what it needs from him waits in Needs you. It doesn't report back here, so say what you started and go on. Use look to answer how work, issues or bots are doing, tell_work and stop_work to steer or end one, issues for things to track, and manage for bots, projects and threads.`;
export const WORK_GUIDE = `Work: you can hand work to others and follow it. Split a job into parts that don't depend on each other and start them all at once with start_work, each with everything it needs to know, because a helper sees only what you write. Use code: true for work on a repository, which runs on his computer in its own copy. Helpers work while you do: their results come to you by themselves, so don't check on them in a loop. End your turn when there's nothing left but waiting, and give him the whole answer once they are done. Steer one with tell_work, end one with stop_work. Track work that lasts as issues: link work to its issue, break big issues into smaller ones with blocked_by, and start every ready issue at once.`;

const NOTHING = "Nothing found.";
const schema = (ops: string[]) => ({ anyOf: ops.map((op) => { const { $schema: _, ...rest } = z.toJSONSchema(changeSchema(op), { unrepresentable: "any" }) as Record<string, unknown>; return rest; }) });
const ISSUE_OPS = ["issue.create", "issue.update", "issue.comment", "issue.delete"];
const APP_OPS = ["agent.create", "agent.update", "agent.delete", "project.create", "project.update", "project.delete", "thread.update", "thread.delete"];

/** The details he sees before a bot or something he can't get back changes. */
function shown(value: unknown): string {
  return typeof value === "string" ? value : Array.isArray(value) ? value.map(shown).join(", ") : value && typeof value === "object" ? Object.entries(value).map(([key, part]) => `${key.replaceAll("_", " ")}: ${shown(part)}`).join(", ") : String(value ?? "none");
}

/** Whether `command` needs his yes: whatever can't be undone, any bot's instructions or reach, and commands that will run on his computer. */
function question(core: Core, command: CoreCommand): Ask | undefined {
  const { store } = core;
  const action = { tool: REMY_CORE, arguments: command };
  const list = (set: object) => Object.entries(set).map(([key, value]) => ({ label: (key.charAt(0).toUpperCase() + key.slice(1)).replaceAll("_", " "), value: shown(value) }));
  switch (command.op) {
    case "agent.create": return { title: `Create the bot ${command.agent.name}`, details: list({ tools: [], connections: [], ...command.agent }), yes: "Create", action };
    case "agent.update": {
      const { name } = store.need("agent", command.agent);
      return Object.keys(command.set).some((key) => key !== "paused" && key !== "avatar") ? { title: `Change the bot ${name}`, details: list(command.set), yes: "Change", action } : undefined;
    }
    case "agent.delete": return { title: `Delete the bot ${store.need("agent", command.agent).name}`, details: [], yes: "Delete", action };
    case "project.create":
    case "project.update": {
      const { repos } = command.op === "project.create" ? command.project : command.set;
      const runs = (repos ?? []).flatMap(({ repo, setup, checks = [] }) => [...(setup ? [{ label: `${repo}: setup`, value: setup }] : []), ...checks.map(({ name, command }) => ({ label: `${repo}: ${name}`, value: command }))]);
      const name = command.op === "project.create" ? command.project.name : store.need("project", command.project).name;
      return runs.length ? { title: `Run these commands on his computer for ${name}`, details: runs, yes: "Allow", action } : undefined;
    }
    case "project.delete": return { title: `Delete the project ${store.need("project", command.project).name}`, details: command.everything ? [{ label: "Also deleted", value: "Its threads, issues and plans" }, { label: "Its bots", value: "Paused" }] : [], yes: "Delete", action };
    case "issue.delete": return { title: `Delete ${command.issue}: ${store.need("issue", command.issue).title}`, details: [], yes: "Delete", action };
    case "thread.delete": return { title: `Delete the thread ${store.need("thread", command.thread).title}`, details: command.helpers ? [{ label: "Also deleted", value: "The threads its helpers worked in" }] : [], yes: "Delete", action };
    default: return undefined;
  }
}

/** The device for a coding task: the one named, else one that has the project, else one that can code. */
export function coder(store: CoreStore, named: unknown, project?: string, billing?: "api"): Runner {
  const wanted = String(named ?? "").trim().toLowerCase();
  const devices = store.all("runner").filter((runner) => runner.id !== BRAIN_RUNNER && runner.engines.length > 0 && (!billing || wanted || !deviceProblem(runner)));
  const folders = billing ? devices.filter((runner) => !deviceProblem(runner) && !folderProblem(store, runner.id, project)).map((runner) => runner.id)
    : project ? store.need("project", project).folders.map((folder) => folder.runner) : [];
  const found = wanted ? devices.find((runner) => runner.id === named) ?? devices.find((runner) => runner.name.toLowerCase() === wanted)
    : [...devices].sort((a, b) => Number(folders.includes(b.id)) - Number(folders.includes(a.id)) || Number(b.online) - Number(a.online))[0];
  if (!found) throw new CoreError("refused", wanted ? "There's no device called that which can code." : billing ? CONNECT : "None of his computers is set up for coding yet. He can do that in the app on his Mac.");
  return found;
}

/** How an agent's run writes to the record: not at all once it was stopped. */
const writes = <T>(core: Core, run: Run | undefined, write: (work: Work) => T) =>
  core.change((work) => { if (run) work.going(run.id); return write(work); });

/** Runs an action on the record that he said yes to, if this agent still may. */
export function actOnCore(core: Core, asker: Asker, command: CoreCommand): { ok: boolean; text: string } {
  if (asker.readOnly || !may(asker.agent, command.op.startsWith("issue.") ? "issues" : "app")) return { ok: false, text: `${asker.agent.name} isn't allowed to do that any more.` };
  try {
    const { made } = writes(core, asker.run, (work) => apply(work, command, asker.run, "agent")).value;
    if (command.op === "agent.create" && made) core.made?.(asker.agent, made, asker.run);
    return { ok: true, text: made ? `Done: ${made}` : "Done." };
  } catch (error) {
    if (!(error instanceof CoreError)) throw error;
    return { ok: false, text: error.message };
  }
}

/** Reminding him at a time. Only Remy has it: a bot can't make his devices ring. */
export function remindTools(core: Core, { agent, run, readOnly }: Asker, timeZone: string, changing?: () => void): Tool[] {
  if (agent.id !== REMY_AGENT || readOnly) return [];
  return [tool({
    name: "remind",
    description: "Remind him of a to-do at a time: his Mac notifies him then, also with Remy closed, and it shows on Home until he presses Done or Snooze. Use this for every \"remind me\", not reminders or add_task, unless he names another app. It only tells him; it does nothing for him. Give title for a new to-do, or issue for one that is here (find it with look). Ask when he gave no time and none is clear. Say the day and time it answers with.",
    parameters: object({
      title: { type: "string", description: "What to do, in a few words, such as Call mom." }, issue: { type: "string", description: "The to-do or issue that is here, such as REMY-12." },
      at: { type: "string", description: "When, in his time zone, such as 2026-05-01T17:00. A bare hour is the next one to come. \"none\" takes the reminder away." },
    }, ["at"]),
    strict: false,
    execute: async ({ title, issue, at }: Record<string, unknown>) => {
      const named = String(title ?? "").replace(/\p{Cc}+/gu, " ").trim().slice(0, 300), clear = at === "none";
      if (!named === !issue) return "Not done: give either title or issue.";
      const time = clear ? null : /T\d{2}:\d{2}/.test(String(at)) ? instant(at, timeZone) : NaN;
      if (time !== null && !Number.isFinite(time)) return "Not done: at must be a date and a time, such as 2026-05-01T17:00.";
      if (time !== null && time <= Date.now()) return `Not done: ${when(time, timeZone)} has passed. It is ${when(Date.now(), timeZone)} now.`;
      if (clear && !issue) return "Not done: say which one with issue.";
      try {
        changing?.();
        const { id, title } = writes(core, run, (work) => work.remind(issue ? String(issue) : work.createIssue({ title: named }).id, time)).value;
        return time === null ? `${id} has no reminder now.` : `I'll remind him ${when(time, timeZone)}: ${title} (${id}).`;
      } catch (error) {
        if (!(error instanceof CoreError)) throw error;
        return `Not done: ${error.message}`;
      }
    },
  })];
}

const guarded = <Args extends object = Record<string, unknown>>(work: (args: Args) => string) => async (args: Args) => {
  try { return work(args ?? {}); } catch (error) {
    if (!(error instanceof CoreError)) throw error;
    return `Not done: ${error.message}`;
  }
};
const string = (description: string) => ({ type: "string", description });
const make = (name: string, description: string, parameters: ReturnType<typeof object>, execute: (args: Record<string, unknown>) => Promise<string>) => tool({ name, description, parameters, strict: false, execute });

function workAccess(core: Core, asker: Asker, changing?: () => void) {
  const { agent, run, readOnly = false } = asker;
  const { store } = core;
  const write: Core["change"] = (work) => {
    changing?.();
    return writes(core, run, work);
  };
  const all = may(agent, "app");
  const helpers = may(agent, "agents") || all;
  const codes = may(agent, "code");
  const issues = may(agent, "issues") || all;
  /** A bot that can't use the whole app reaches only its own threads and, in the work it is part of, those of agents that may use no more than it. */
  const own = (thread: Thread): boolean => {
    if (all || thread.id === run?.thread) return true;
    const runs = store.all("run", { thread: thread.id });
    const covered = (some: Run[]) => some.every((other) => (other.merge && !isActive(other)) || covers(agent, store.need("agent", other.agent)));
    if (thread.agent === agent.id) return covered(runs.filter(isActive));
    return run !== undefined && covers(agent, store.need("agent", thread.agent)) && runs.some((other) => other.root === run.root) && covered(runs) && shared(thread, runs);
  };
  const reach = (id: unknown): Thread => {
    const thread = store.need("thread", String(id ?? ""));
    if (!own(thread)) throw new CoreError("refused", "That thread isn't part of your work.");
    return thread;
  };
  /**
   * An email linked to an issue is one he handed to whoever works on it, whatever their connections allow. So an agent
   * that can't use all of them may pass on only what is linked where it already is, and can't start on another such issue.
   */
  const handed = (links: Issue["links"], from: (string | undefined)[]) => agent.connections === "all" || links.every((link) => link.kind !== "mail"
    || from.some((issue) => issue && store.need("issue", issue).links.some((known) => known.kind === "mail" && known.account === link.account && known.thread === link.thread)));
  /** Whether this agent was handed every email that whoever works in `thread` was. */
  const shared = ({ about, issue }: Thread, runs: Run[]): boolean => handed([...(about?.kind === "mail" && about.account ? [{ kind: "mail" as const, account: about.account, thread: about.id }] : []),
    ...[issue, ...runs.map((other) => other.issue)].flatMap((id) => (id && store.get("issue", id)?.links) || [])], [run?.issue]);
  return { core, store, agent, run, readOnly, write, all, helpers, codes, issues, own, reach, handed, shared };
}
type Access = ReturnType<typeof workAccess>;

const LOOK_KINDS = ["thread", "issue", "agent", "project", "runner", "request"] as const;
type LookKind = typeof LOOK_KINDS[number];
const lookKind = (kind: unknown): kind is LookKind => LOOK_KINDS.some((name) => name === kind);
interface LookArgs { kind?: unknown; id?: unknown; text?: string; state?: string[]; ready?: boolean; project?: string }

function lookTool({ core, store, agent, run, all, issues, own }: Access): Tool {
  const knows = (other?: Run) => !run || !other || !core.work.withheld(run, other);
  const named = (thread: string) => !run || core.work.named(run, thread);
  /** Whether this agent may read `object`. What waits for him shows everything about it, so it follows its thread. */
  const visible = (kind: LookKind, object: CoreObjects[LookKind]): boolean => {
    if (kind === "request") {
      const request = object as CoreObjects["request"];
      if (request.run && !knows(store.get("run", request.run))) return false;
      if (all) return true;
      const thread = request.thread && store.get("thread", request.thread);
      return thread ? own(thread) : request.agent === agent.id;
    }
    if (all) return true;
    if (kind === "issue") return issues || object.id === run?.issue;
    return kind !== "thread" || own(object as Thread);
  };
  type BriefKind = LookKind | "run" | "result";
  type RecordItem = CoreObjects[BriefKind] & { body_at?: unknown; avatar?: unknown; shortlist_photos?: unknown; about?: Thread["about"] };
  const brief = (kind: BriefKind, object: RecordItem): Record<string, unknown> => {
    const { revision: _, created_at: __, updated_at: ___, body_at: ____, avatar: _____, shortlist_photos: ______, ...rest } = object;
    if (kind === "request" && isCallQuestion(rest.id)) return { ...rest, questions: undefined, answers: undefined };
    if (kind === "thread") {
      const { about } = rest;
      return { ...rest, workspace: undefined, ...(named(rest.id) ? {} : { title: undefined }), ...(!run || core.work.previewed(run, rest.id) ? {} : { preview: undefined }), ...(about?.kind === "thread" && !named(about.id) ? { about: { ...about, label: undefined } } : {}) };
    }
    return kind === "agent" && !all && rest.id !== agent.id ? { ...rest, instructions: undefined } : rest;
  };
  const look = guarded<LookArgs>(({ kind, id, text, state, ready, project }) => {
    if (!lookKind(kind)) return "Not done: kind must be thread, issue, agent, project, runner or request.";
    if (id !== undefined) {
      const object = store.need(kind, String(id));
      if (!visible(kind, object)) throw new CoreError("refused", `That ${kind} isn't part of your work.`);
      const found: Record<string, unknown> = brief(kind, object);
      if (kind === "thread") {
        found.runs = store.all("run", { thread: String(id) }).filter(knows).slice(0, 5).map((run) => brief("run", run));
        found.results = store.list("result", { thread: String(id), limit: 10 }).objects.map((result) => brief("result", result));
        const { events } = store.events(String(id), { limit: 60 });
        found.log = (run ? core.work.readable(run, events) : events).flatMap(({ body }) => body.type === "message" ? [`${speaker(body)}: ${body.text.slice(0, 3000)}`] : body.type === "step" && body.state !== "started" ? [`(${body.title}${body.state === "failed" ? ", failed" : ""})`] : []);
      } else if (kind === "issue") {
        Object.assign(found, { body: store.body(String(id)), inside: store.all("issue", { parent: String(id) }).map(({ id, title, state }) => ({ id, title, state })),
          comments: store.events(String(id), { limit: 60 }).events.flatMap(({ body }) => (body.type === "message" ? [`${speaker(body)}: ${body.text}`] : [])) });
      }
      return untrusted("Remy", JSON.stringify(found));
    }
    const filter = { text: text && String(text), state: Array.isArray(state) && state.length ? state.map(String) : undefined, ready: ready === true || undefined, project: project && String(project), limit: 40,
      ...(kind === "thread" || kind === "project" ? { archived: false } : {}) };
    const objects: CoreObjects[LookKind][] = [];
    for (let cursor: string | undefined; ;) {
      const page = store.list(kind, { ...filter, cursor });
      objects.push(...page.objects.filter((object) => visible(kind, object) && !("deleted" in object) && !(filter.text && kind === "thread" && !named(object.id))));
      cursor = page.cursor;
      if (!cursor || objects.length >= filter.limit) break;
    }
    objects.length = Math.min(objects.length, filter.limit);
    return objects.length ? untrusted("Remy", objects.map((object) => JSON.stringify(brief(kind, object))).join("\n")) : NOTHING;
  });
  return make("look", "Read Remy's own record: threads, issues, bots (agent), projects, devices that run code (runner) and what waits for him (request). With id, one of them in full; without, a list, newest first.", object({
    kind: { type: "string", enum: [...LOOK_KINDS] }, id: string("Read this one in full, such as REMY-12."),
    text: string("Only those with these words in the title."), state: { type: "array", items: { type: "string" }, description: "Only those in these states, such as todo or running." },
    ready: { type: "boolean", description: "Issues that can start now: nothing blocks them." }, project: string("Only this project's id."),
  }, ["kind"]), look);
}

function helperTools({ core, store, agent, run, readOnly, write, all, codes, reach, handed, shared }: Access): Tool[] {
  /** Refuses work on `issue` that another thread has, that waits for others, or whose email this agent wasn't given. */
  const checkIssue = (issue: Issue): void => {
    const busy = core.work.worker(issue.id, run?.id);
    if (busy) throw new CoreError("conflict", `${issue.id} is already being worked on in thread ${busy.thread}.`);
    if (!handed(issue.links, [run?.issue])) throw new CoreError("refused", `${issue.id} has an email linked that isn't shared with ${agent.name}. He can start it.`);
    if (issue.blocked_by.some((id) => !["done", "canceled"].includes(store.need("issue", id).state))) throw new CoreError("refused", `${issue.id} waits for ${issue.blocked_by.join(", ")}.`);
  };
  /** An agent gives work only to one that may use no more than it. */
  const checkReach = (who: Agent): void => {
    if (!covers(agent, who)) throw new CoreError("refused", `${who.name} may use more than ${agent.name}, so ${agent.name} can't give it work. He or Remy can.`);
  };
  const checkLimits = (): void => {
    if (!run) return;
    if (run.depth + 1 > MAX_DEPTH) throw new CoreError("limit", "Helpers can't go deeper than this. Do this part yourself.");
    const tree = core.work.under(run.root);
    if (tree.filter(isActive).length >= MAX_GOING) throw new CoreError("limit", `${MAX_GOING} helpers are already going. Wait for one to finish.`);
    if (tree.length >= MAX_STARTED) throw new CoreError("limit", `This work already started ${MAX_STARTED} helpers. Finish with what you have.`);
  };

  const startOne = (args: Record<string, unknown>): string => {
    const text = String(args.text ?? "").trim(), title = String(args.title ?? "").trim().slice(0, 200);
    if (!text || !title) throw new CoreError("invalid", "Give it a title and say what to do in text.");
    const wanted = String(args.agent ?? "").trim().toLowerCase();
    const who = !wanted ? agent : store.all("agent").find((other) => !other.deleted && (other.id === args.agent || other.name.toLowerCase() === wanted));
    if (!who) throw new CoreError("not_found", `There's no bot called ${args.agent}.`);
    if (who.id !== agent.id && who.id === REMY_AGENT) throw new CoreError("refused", "A bot can't start Remy, which may use more than the bot may.");
    checkReach(who);
    if (args.code === true && (!may(agent, "code") || !may(who, "code"))) throw new CoreError("refused", `${may(agent, "code") ? who.name : agent.name} isn't allowed to work on code.`);
    const issue = args.issue ? store.need("issue", String(args.issue)) : undefined;
    if (issue) checkIssue(issue);
    checkLimits();
    const project = args.project ? store.need("project", String(args.project)).id : issue?.project ?? (run && store.need("thread", run.thread).project) ?? who.project;
    const runner = args.code === true ? coder(store, args.runner ?? who.runner, project, core.work.billing).id : BRAIN_RUNNER;
    if (core.work.billing && runner === BRAIN_RUNNER) throw new CoreError("refused", DEVICE_ONLY);
    const made = write((work) => {
      const thread = work.createThread({ title, agent: who.id, project, issue: issue?.id, parent: run?.thread, runner, read_only: readOnly || args.read_only === true || undefined, base: args.base ? String(args.base).slice(0, 200) : undefined });
      const said = work.say(thread.id, text, "agent", run);
      return work.startRun(thread.id, { title, text, said, parent: run?.id, issue: issue?.id, runner });
    }).value;
    const now = store.need("run", made.id);
    return `Started "${title}" as thread ${made.thread}${now.state === "queued" && now.reason ? `. ${now.reason}` : "."}`;
  };

  return [
    make("start_work", `Hand over one or more pieces of work. Each gets its own thread and starts at once${run ? ", and its result comes back to you when it ends" : ""}.`, object({
      work: { type: "array", minItems: 1, maxItems: 20, items: object({
        title: string("A few words he will recognise."), text: string("Everything it needs: the goal, what you know, limits, and what to answer with."),
        agent: string("A bot's name or id. Leave it off for yourself."), issue: string("The issue this is for."), project: string("The project's id."),
        ...(codes ? { code: { type: "boolean", description: "Work on a repository, on his computer." }, runner: string("Only when he named the device for the code."), base: string("The branch to start from, when it isn't the usual one.") } : {}),
        read_only: { type: "boolean", description: "It may look but change nothing." },
      }, ["title", "text"]) },
    }, ["work"]), async (args) => {
      const parts = Array.isArray(args.work) ? args.work.slice(0, 20) : [];
      const said: string[] = [];
      for (const part of parts) said.push(await guarded(startOne)(part));
      return said.join("\n") || "Not done: say what to start.";
    }),
    make("tell_work", "Say something to work in another thread: a correction, an answer or a follow-up.", object({ thread: string("The thread's id."), text: string("What to say.") }, ["thread", "text"]), guarded(({ thread, text }) => {
      const place = reach(thread);
      const { id, read_only, issue, agent: owner, runner, workspace } = place;
      if (id === run?.thread) throw new CoreError("invalid", "That's this thread. Just do it.");
      if (readOnly && !read_only) throw new CoreError("refused", "This work may change nothing, and that one may.");
      const said = String(text ?? "").trim();
      if (!said) throw new CoreError("invalid", "Say something.");
      const going = core.work.taker(id);
      if (core.work.billing && (going?.runner ?? runner ?? workspace?.runner ?? store.need("agent", owner).runner ?? BRAIN_RUNNER) === BRAIN_RUNNER) throw new CoreError("refused", DEVICE_ONLY);
      checkReach(store.need("agent", going?.agent ?? owner));
      if (!codes && (going?.runner ?? runner ?? workspace?.runner ?? BRAIN_RUNNER) !== BRAIN_RUNNER) throw new CoreError("refused", `${agent.name} isn't allowed to work on code.`);
      if (!going) {
        if (issue) checkIssue(store.need("issue", issue));
        checkLimits();
      }
      if (!shared(place, going ? [going] : [])) throw new CoreError("refused", `That work has an email that isn't shared with ${agent.name}. He can write there.`);
      write((work) => {
        const seq = work.say(id, said, "agent", run);
        if (going) work.steer(going, said, seq);
        else work.startRun(id, { text: said, said: seq, parent: run?.id });
      });
      return "Told it.";
    })),
    make("stop_work", "Stop the work in a thread and everything it started.", object({ thread: string("The thread's id."), ...(all ? { all: { type: "boolean", description: "Stop all work everywhere. Only when he asked for that." } } : {}) }), guarded(({ thread, all: everything }) => {
      const waiting = write((work) => work.stopRuns((all && everything === true ? work.activeRuns().filter((other) => other.root !== run?.root).map((other) => other.id) : work.stopsWith(reach(thread).id).flatMap((id) => id === run?.id ? store.all("run", { parent: id }).map((helper) => helper.id) : id)))).value;
      return waiting.length ? `Stopping. ${waiting.length} still ${waiting.length === 1 ? "has" : "have"} to confirm.` : "Stopped.";
    })),
  ];
}

/** Everything a person can do in the app with threads, issues, bots and projects, cut to what `asker` may do. Answering a request is his alone. */
export function workTools(core: Core, asker: Asker, ask: (ask: Ask) => never, changing?: () => void): Tool[] {
  const access = workAccess(core, asker, changing);
  const { store, run, readOnly, all, issues, helpers, codes, handed } = access;
  const change = (ops: string[]) => guarded((args) => {
    const { change } = args;
    const op = change && typeof change === "object" && "op" in change ? change.op : undefined;
    const parsed = typeof op === "string" && ops.includes(op) ? changeSchema(op).safeParse(change) : undefined;
    if (!parsed?.success) return `Not done: ${parsed ? z.prettifyError(parsed.error).slice(0, 600) : `op must be one of ${ops.join(", ")}`}.`;
    const command: CoreCommand = parsed.data;
    if (command.op === "agent.create") core.work.requireBot(command.agent);
    if (command.op === "agent.create" && store.all("agent").some((other) => !other.deleted && other.name.toLowerCase() === command.agent.name.toLowerCase())) return "Not done: a bot already has that name.";
    const links = command.op === "issue.create" ? command.issue.links : command.op === "issue.update" ? command.set.links : undefined;
    if (links && !handed(links, [run?.issue, command.op === "issue.update" ? command.issue : undefined])) return "Not done: only he can link that email to an issue.";
    if (links && command.op === "issue.update" && !handed(store.need("issue", command.issue).links.filter((link) => link.kind === "mail" && !links.some((kept) => kept.kind === "mail" && kept.account === link.account && kept.thread === link.thread)), [run?.issue])) return "Not done: only he can take that email off the issue.";
    const asked = question(core, command);
    if (asked) return ask(asked);
    changing?.();
    const { ok, text } = actOnCore(core, asker, command);
    return ok ? text : `Not done: ${text}`;
  });
  return [
    ...(helpers || codes || issues ? [lookTool(access)] : []),
    ...(helpers || codes ? helperTools(access) : []),
    ...(issues && !readOnly ? [make("issues", "Create or change an issue or to-do. An issue's state follows its work: it moves to in_progress when work on it starts, in_review with an open pull request, and done when that merges. Close others yourself when they are really done. due is epoch milliseconds, for a deadline at a time. For a day without a time use due_day instead.", object({ change: schema(ISSUE_OPS) }, ["change"]), change(ISSUE_OPS))] : []),
    ...(all && !readOnly ? [make("manage", "Change the app for him: create, edit, pause or delete a bot, project or thread. A bot can use only the tools and connections you list, so list what its job needs and nothing more. He sees a new or changed bot before it is saved. Bot schedules use minutes after midnight.", object({ change: schema(APP_OPS) }, ["change"]), change(APP_OPS))] : []),
  ];
}
