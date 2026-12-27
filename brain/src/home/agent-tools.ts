import type OpenAI from "openai";
import type { Tool } from "@openai/agents";
import type { Turn } from "../agent.ts";
import { type ActivityItem, type App, type AppAction, appRead, connectionKey, type ComposioApps, receipt, settle } from "../apps.ts";
import { Calendar, localDay, Refusal } from "../calendar.ts";
import { feedFailure } from "../feed.ts";
import { type EventEdits, eventPress, onGoogle, Unconfirmed } from "../event-edit.ts";
import { OWNER, sha256 } from "../homes.ts";
import { untrusted } from "../untrusted.ts";
import { sum } from "../core/agents.ts";
import { type Home as AgentHome, usageOf } from "../core/body.ts";
import { GrantedApps, may, usesApps } from "../core/grants.ts";
import { requireRoute, routeProblem } from "../core/subscription.ts";
import { BRAIN_RUNNER } from "../core/states.ts";
import type { Agent as CoreAgent, CoreCommand, Run as CoreRun } from "../core-contract.ts";
import type { CallRecord } from "../phone/record.ts";
import { ASKED_MS } from "../phone/store.ts";
import { VOICE_NOTE } from "../app-voice.ts";
import type { MailCompose, MailOut } from "../mail-contract.ts";
import { addresses, gmailId, mailWords } from "../mail-read.ts";
import { RANK } from "../line.ts";
import { keysClient } from "../keys.ts";
import { hisWords, namesStore, shortlist, shortlistTool } from "../shortlist.ts";
import { Tasks } from "../tasks.ts";
import { appsTool } from "../tools/apps.ts";
import { askHimTool } from "../tools/ask-him.ts";
import { asksForResult, calledAs, callTools } from "../tools/calls.ts";
import { answersMail, gmailTool, MAIL_DRAFT, MAIL_SEND, type MailGiven, saveApprovedDraft, sendApproved } from "../tools/gmail.ts";
import { forgetTool, memoryTools, REMY_FORGET } from "../tools/memory.ts";
import { actOnCore, REMY_CORE, remindTools, workTools } from "../tools/work.ts";
import { draftTool, planGuide } from "../tools/plan.ts";
import { ranHere } from "../core/old-bots.ts";
import { REMY_AGENT } from "../core/work.ts";
import { type EventEdit, REMY_EVENT } from "../tools/events.ts";
import { type Plans, planReads, planTools } from "../tools/plans.ts";
import { callStop } from "../runs.ts";
import { REMY_BULK } from "../bulk.ts";
import * as rows from "../did.ts";
import { AGENT_CALL_MS, CONVERSATION_MS, STALE_ASK_MS } from "./constants.ts";
import type { Seat } from "./types.ts";
import type { AnswerHost } from "./answer-precheck.ts";
import type { MailServices } from "./mail-services.ts";
import { hisDrafts } from "./app-ops.ts";
import { leftOf, wroteTo } from "./call-ops.ts";

interface AgentHost extends Pick<AnswerHost,
  | "apps" | "bots" | "budget" | "calendar" | "changed" | "cloud" | "cloudReads"
  | "core" | "did" | "didAct" | "feed" | "gone" | "hasCore" | "homeCtx" | "homeEnv" | "inLine" | "local"
  | "memoryFor" | "phoneLine" | "reaches" | "receipted" | "recorded" | "runs" | "tasks" | "undos" | "wiped" | "yetToCall"
>, Pick<MailServices, "feedChanged" | "homeMailDesk" | "mailChanged" | "mailDeskFor" | "mailSentBy" | "pushToSocket"> {
  lookForMail(home: string | undefined, sent?: boolean): Promise<void>;
}

interface AgentState {
  readonly aloud: Set<string>;
  readonly eventEdits: EventEdits;
  readonly scopedPlans: Map<string, { calendar: Calendar; tasks: Tasks }>;
  seat(): Seat | undefined;
  coreSeat(): Promise<Seat>;
  callRecord(): CallRecord | undefined;
  coreSockets(): WebSocket[];
  reachable(ws: WebSocket): boolean;
  wake(at: number): void;
}

/** His calendar and tasks as `agent` may see them: one given only some accounts never gets what another account's read left behind. */
function plansFor(host: AgentHost, state: AgentState, { connections }: CoreAgent): { calendar: Calendar; tasks: Tasks } {
  if (connections === "all") return { calendar: host.calendar, tasks: host.tasks };
  const scope = connections.map(({ app, key = "" }) => `${app}=${key}`).sort().join(",") || "none";
  const found = state.scopedPlans.get(scope) ?? { calendar: new Calendar(host.homeCtx.storage.sql, Date.now, scope, host.calendar.cache), tasks: new Tasks(host.homeCtx.storage.sql, Date.now, scope) };
  state.scopedPlans.set(scope, found);
  return found;
}

/** What the shared core's agents get from this home: the same model client, memory, apps, calendar and tasks as Chat. */
export function agentHome(host: AgentHost, state: AgentState): AgentHome {
  const appsFor = async (job: Parameters<AgentHome["client"]>[0]) => {
    const apps = usesApps(job.agent) ? await host.apps((await state.coreSeat()).home) : undefined;
    return apps && new GrantedApps(apps, job.agent, job.readOnly, (thread, account) => hisDrafts(host.feed, apps, thread, account));
  };
  const client: AgentHome["client"] = async ({ run, scheduled, his }, waiting) => {
    const { home, install } = await state.coreSeat();
    const { store, work } = host.core();
    if (work.billing) requireRoute(routeProblem(store, store.need("thread", run.thread), { ...run, runner: BRAIN_RUNNER }));
    const watched = () => host.core().shown(run.thread);
    return keysClient(host.homeEnv, install, undefined, undefined, host.budget(home, { waited: watched, progress: { handoff: false, steps: 0 } }), undefined,
      { ...host.inLine(install, () => (his || watched() ? RANK.first : scheduled ? RANK.later : RANK.asked)), ms: AGENT_CALL_MS, waiting, family: "core", work: run.root });
  };
  const draftedBy = (by: rows.By) => ({ account, to, subject }: MailCompose) =>
    host.did(rows.acted(crypto.randomUUID(), { tool: "GMAIL_CREATE_EMAIL_DRAFT", arguments: { to, subject } }, undefined, { ok: true }),
      { ...by, from: [account], key: undefined });
  return {
    model: host.homeEnv.MODEL,
    timeZone: () => state.seat()?.timeZone ?? "America/Los_Angeles",
    note: ({ run }) => (state.aloud.has(run.id) ? VOICE_NOTE : ""),
    planning: (plan) => planGuide(host.core(), plan),
    client,
    memory: async ({ text }) => {
      const facts = await host.memoryFor((await state.coreSeat()).home).context(text);
      return facts && untrusted("memory", facts);
    },
    calls: (job) => callsFor(host, state, job) !== undefined,
    tools: async (job, turn, ask) => {
      const { agent, readOnly } = job;
      const { home, timeZone } = await state.coreSeat();
      // Nothing here can start or change anything, whatever this agent may do elsewhere.
      if (job.plan) return [...memoryTools(host.memoryFor(home), turn).filter(({ name }) => name === "recall"), ...workTools(host.core(), job, ask).filter(({ name }) => name === "look"), draftTool(host.core(), job.plan, job.run)];
      turn.learning = (await host.homeCtx.storage.get<boolean>("learning")) !== false;
      const apps = await appsFor(job);
      const by = { ...rows.coreBy(agent, job.run, host.core().store), gone: host.gone() };
      turn.reaches = (action) => host.reaches(action);
      turn.acted = (action, app, result, id = crypto.randomUUID()) => { if (app) agentDid(host, state, id, action, app, result, by); };
      const plans: Plans = {
        ...plansFor(host, state, agent), timeZone,
        cloud: async (calendar) => agent.connections === "all" ? (calendar ? host.cloudReads(home, true, undefined, turn.abort.signal) : host.cloud(home, undefined, turn.abort.signal))
          : apps ? { apps: (await apps.connected()).map(({ slug }) => slug), run: (tool, args) => apps.execute(tool, args, turn.abort.signal) } : { apps: [] },
        changed: (item, what, thing) => {
          host.did(rows.planned(what, item, host.undos.peek(item.id), thing), by);
          for (const ws of host.homeCtx.getWebSockets()) if (state.reachable(ws)) host.homeCtx.waitUntil(host.changed(ws, home, timeZone, item, [what]));
        },
        failed: (...failure) => host.did(rows.notPlanned(...failure), by),
        ...(changesEvents(job) ? { events: { edits: state.eventEdits, ask, run: job.run.id, quiet: agent.kind === "remy" && !job.scheduled, save: (edit) => eventByAgent(host, state, job, edit, turn.abort.signal) } } : {}),
      };
      const desk = may(agent, "mail") ? host.mailDeskFor(home) : undefined;
      const mail = desk && gmailTool(desk, agent.connections, { given: handedMail(host, job.run), readOnly, ask, signal: turn.abort.signal, drafts: turn.drafts,
        drafted: draftedBy(by) });
      return [
        askHimTool(ask),
        ...(may(agent, "memory") ? memoryTools(host.memoryFor(home), turn).filter(({ name }) => name === "recall" || (name === "remember" && !readOnly)) : []),
        ...(may(agent, "memory") && !readOnly ? [forgetTool(host.memoryFor(home), ask)] : []),
        ...[...(readOnly ? [] : planTools(plans, turn)), ...planReads(plans, turn, readOnly, agent.glance)].filter(({ name }) => may(agent, name === "add_event" || name === "agenda" ? "calendar" : "tasks")),
        ...(apps ? [appsTool(apps, turn, undefined)] : []),
        ...(mail ? [mail] : []),
        ...agentCalls(host, state, job, turn),
        ...(may(agent, "web") && host.homeEnv.WEB_SEARCH_SOURCES === "on" ? [shortlistFor(host, job, turn, home, timeZone, () => client(job, () => {}))] : []),
        ...workTools(host.core(), job, ask), ...remindTools(host.core(), job, timeZone),
      ];
    },
    act: async (job, action, signal) => {
      const { home, timeZone } = await state.coreSeat();
      if (action.tool === MAIL_DRAFT) {
        const desk = !job.readOnly && may(job.agent, "mail") && host.mailDeskFor(home);
        if (!desk) return { ok: false, text: "Saving drafts isn't allowed any more." };
        return saveApprovedDraft(desk, job.agent.connections, action.arguments, signal, draftedBy({ ...rows.coreBy(job.agent, job.run, host.core().store), gone: host.gone() }));
      }
      const desk = action.tool === MAIL_SEND ? await host.homeMailDesk() : undefined;
      if (action.tool === REMY_EVENT) return eventByAgent(host, state, job, action.arguments as unknown as EventEdit, signal);
      const apps = [REMY_FORGET, REMY_CORE, MAIL_SEND].includes(action.tool) ? undefined : await appsFor(job);
      // All that is awaited comes first, so no delete can fall between this check and what the yes changes.
      if (signal?.aborted) return { ok: false, text: "It was stopped before it was done." };
      if (action.tool === REMY_FORGET) {
        if (!may(job.agent, "memory") || job.readOnly) return { ok: false, text: `${job.agent.name} can't change what Remy remembers any more.` };
        const gone = await host.memoryFor(home).forget(action.arguments.ids as number[]);
        return { ok: true, text: `Forgot ${gone.length}.` };
      }
      if (action.tool === REMY_CORE) return actOnCore(host.core(), job, action.arguments as unknown as CoreCommand);
      if (action.tool === MAIL_SEND) {
        if (!desk) return { ok: false, text: "Failed: Mail is off." };
        const mail = action.arguments as Partial<MailOut>;
        const { key = crypto.randomUUID(), account = "", to = [], subject = "" } = mail;
        const by = rows.coreBy(job.agent, job.run, host.core().store);
        host.recorded((record) => record.claim(`mail:${key}`, { ...by, key: rows.keyOf({ ...mail, key: action.tool, seen: undefined }) }));
        const result = await sendApproved(desk, may(job.agent, "mail") && !job.readOnly ? job.agent.connections : [], action.arguments, signal);
        if (!result.ok && !result.unsure && !signal?.aborted) host.did(rows.mailed({ ...mail, key, account, to, subject, at: Date.now(), state: "failed" }), { ...by, gone: host.gone() });
        agentActivity(host, state, { id: `mail:${key}`, at: Date.now(), app: "gmail", undoable: false, afterYes: true,
          text: `${result.ok ? "Sent" : result.unsure ? "Not confirmed" : "Not sent"}: email to ${to.join(", ")}${subject ? `, "${subject}"` : ""}` }, { agent: job.agent.id, thread: job.run.thread });
        if (result.ok && !mail.thread) host.homeCtx.waitUntil(host.lookForMail(home, true).catch((error) => console.warn(JSON.stringify({ event: "mail_news_failed", ...feedFailure(error) }))));
        return result;
      }
      if (!apps) return { ok: false, text: `${job.agent.name} can't use his apps any more.` };
      const by = { ...rows.coreBy(job.agent, job.run, host.core().store), gone: host.gone() };
      const result = await settle(host.local(action, { home, apps: apps as unknown as ComposioApps, signal, receipt: (item) => agentActivity(host, state, item, by), did: (entry) => host.did(entry, by) }) ?? apps.run(action, signal));
      const app = host.receipted(action) ? undefined : await apps.appOf(action.tool).catch(() => undefined);
      if (app) agentDid(host, state, crypto.randomUUID(), action, app, result, by);
      if (result.ok) host.homeCtx.waitUntil(agentChanged(host, state, home, timeZone, action).catch((error) => console.warn(JSON.stringify({ event: "agent_change_push_failed", ...feedFailure(error) }))));
      return result;
    },
    answers: async ({ agent, readOnly }, action, signal) => {
      const { thread_id: thread, recipient_email, extra_recipients, cc, bcc } = action.arguments;
      const apps = gmailId(thread) ? await host.apps((await state.coreSeat()).home) : undefined;
      if (!apps || !gmailId(thread)) return undefined;
      const near = AbortSignal.any([signal, AbortSignal.timeout(CONVERSATION_MS)]);
      const id = await (async () => (action.account ?? await new GrantedApps(apps, agent, readOnly).route(action.tool, action.arguments))?.id ?? await apps.connectedAccount("gmail", near))().catch(() => undefined);
      if (!id) return undefined;
      const its = await mailWords((tool, args, signal) => apps.execute(tool, args, signal, { app: "gmail", id }), thread, near).catch(() => ({ subject: "", messages: [], seen: [] }));
      return { account: { app: "gmail", id }, seen: its.seen, ...answersMail(await connectionKey("gmail", id), thread, its, addresses([recipient_email, extra_recipients, cc, bcc].flat()).map((one) => one.email)) };
    },
    wait: (work) => host.homeCtx.waitUntil(work),
    wake: state.wake,
    due: ({ old_bot, schedule }, at) => { if (old_bot && schedule) ranHere(host.homeCtx.storage.sql, old_bot, host.bots.ran(old_bot, localDay(at, schedule.time_zone))); },
    schedules: host.homeEnv.BOT_SCHEDULES === "on",
  };
}

/** What an agent changed in his mail or calendar is read again, as after a yes in Chat, so what no longer waits for him leaves. */
async function agentChanged(host: AgentHost, state: AgentState, home: string | undefined, timeZone: string, action: AppAction): Promise<void> {
  if (host.wiped || appRead(action.tool, action.arguments)) return;
  const app = action.tool === REMY_BULK ? String(action.arguments.app ?? "") : action.tool.split("_")[0].toLowerCase();
  if (app === "gmail") {
    await host.mailSentBy(home, action);
    return host.mailChanged(home);
  }
  if (app !== "googlecalendar") return;
  const key = action.account ? await sha256(action.account.id) : (await host.cloudReads(home)).google?.key;
  if (key) await host.feed.moved("googlecalendar", key);
  host.calendar.invalidate(app);
  await host.feedChanged(home);
  await Promise.all(host.homeCtx.getWebSockets().filter((ws) => state.reachable(ws)).map((ws) => host.changed(ws, home, timeZone, undefined, ["calendar"])));
}

function shortlistFor(host: AgentHost, job: Parameters<AgentHome["client"]>[0], turn: Turn, home: string | undefined, timeZone: string, client: () => Promise<OpenAI>): Tool {
  const { run, agent } = job;
  const model = job.model ?? host.homeEnv.MODEL;
  const id = `res_${run.id}_${turn.callId}`;
  return shortlistTool({
    look: async (wanted) => shortlist(await client(), model, wanted, Date.now(), timeZone, turn.abort.signal, (reply) => void host.core().change(({ store }) => {
      const now = store.get("run", run.id);
      if (now) store.set("run", now, { usage: sum(now.usage, usageOf(model, reply)) });
    })),
    keep: (title, found) => void host.core().change((work) => {
      const { thread } = work.going(run.id);
      work.store.add("result", { id, kind: "shortlist", title, shortlist: found, run: run.id, thread });
      work.store.append(thread, { type: "result", result: id }, run.id);
    }),
    made: () => host.core().store.get("result", id)?.shortlist,
    his: async (store) => {
      const facts = may(agent, "memory") ? await host.memoryFor(home).recall("Amazon store", 40).catch(() => []) : [];
      return namesStore(store, hisWords(host.core().store, run), agent.instructions, facts.filter((fact) => !fact.fromNote).map(({ text }) => text));
    },
  });
}

/** Remy's phone, for work Remy itself does and he can see: not a bot's, a schedule's, a helper's or read-only work. */
function callsFor(host: AgentHost, state: AgentState, { agent, run, scheduled, readOnly }: Parameters<AgentHome["client"]>[0]) {
  return agent.id === REMY_AGENT && !run.parent && !scheduled && !readOnly && state.seat()?.home === OWNER ? host.phoneLine() : undefined;
}

function agentCalls(host: AgentHost, state: AgentState, job: Parameters<AgentHome["client"]>[0], turn: Turn): Tool[] {
  const line = callsFor(host, state, job);
  if (!line) return [];
  const { run, text } = job;
  const { store } = host.core();
  // His message and the run it starts are saved as one, next to each other. What Chat or an agent wrote for this run isn't his word for a call.
  const [start] = store.events(run.thread, { run: run.id, after: 0, limit: 1 }).events;
  const [asked] = start ? store.events(run.thread, { before: start.seq, limit: 1 }).events : [];
  const his = asked?.body.type === "message" && asked.body.from === "me" && asked.body.text === text;
  const wrote = () => wroteTo(host, run);
  const more = wrote(), added = more.length;
  // Neither is what he asked before he added something, nor anything he isn't known to have typed: the microphone may have heard someone else.
  turn.tapOnly = added > 0 || !his || asked.body.type !== "message" || !asked.body.typed;
  turn.canDispatch = () => !turn.abort.signal.aborted;
  const request = `${run.id}:${added}`;
  const wants = [...(his ? [{ text, at: asked.at }] : []), ...more].filter((one) => asksForResult(one.text)).at(-1)?.at;
  const stop = callStop(more.at(-1)?.text ?? (his ? text : ""));
  turn.calls = {
    propose: async (errand) => {
      const result = await line.propose({ ...errand, request, run: run.id, called: calledAs([text, ...more.map((one) => one.text)], errand.called), began: start?.at, wants, asked: errand.asked && wrote().length === added && Date.now() - asked.at < STALE_ASK_MS });
      if ("refused" in result) return result;
      state.callRecord()?.made(result.call);
      if (wrote().length === added || result.call.state !== "starting") return result;
      await line.hold(request);
      return { call: { ...result.call, state: "asking", starts_at: undefined } };
    },
    // After that, a "don't call me" he said since may be forgotten.
    callHim: async (brief, at) => Date.now() - asked.at < ASKED_MS ? line.callHim(brief, at, request) : { refused: "He asked for that too long ago. He has to ask again." },
    stop: async () => { await line.stopCalls({ request }); },
    // Only the last thing he wrote, so a correction takes an earlier "stop" back.
    ...(stop ? { stopAsked: async () => { const never = host.yetToCall(stop), stopped = await line.stopCalls({ ...stop, never }); return { stopped, never: false, ...(stopped.length ? {} : await leftOf(host, line, stop, never)) }; } } : {}),
  };
  return callTools(turn.calls, turn).filter(({ name }) => name !== "call_him" || !turn.tapOnly);
}

/** The email conversations he handed to whoever does this run: the one its thread is about, then those linked to its issue. */
function handedMail(host: AgentHost, run: CoreRun): MailGiven[] {
  const { store } = host.core();
  const about = store.get("thread", run.thread)?.about;
  const links = (run.issue ? store.get("issue", run.issue)?.links : undefined) ?? [];
  const given = [...(about?.kind === "mail" && about.account ? [{ account: about.account, thread: about.id }] : []),
    ...links.flatMap((link) => link.kind === "mail" ? [{ account: link.account, thread: link.thread }] : [])];
  return given.filter((one, at) => given.findIndex((other) => other.account === one.account && other.thread === one.thread) === at);
}

/** An agent's change in one of his apps, done or not, for What Remy did. */
function agentDid(host: AgentHost, state: AgentState, id: string, action: AppAction, app: App, result: { ok: boolean; text: string; data?: unknown; unsure?: boolean }, by: ReturnType<typeof rows.coreBy> & rows.By): void {
  host.homeCtx.waitUntil(host.didAct(id, action, app, result, by));
  agentActivity(host, state, { id, at: Date.now(), ...receipt(action, app, result) }, by);
}

function agentActivity(host: AgentHost, state: AgentState, item: ActivityItem, { agent, thread }: { agent: string; thread: string }): void {
  for (const ws of state.coreSockets()) host.pushToSocket(ws, JSON.stringify({ type: "activity", item: { ...item, agent, thread } }));
}

/** Changing an event's guests and repeats goes through the Google account Remy uses, so only an agent with every account may. */
function changesEvents({ agent, readOnly }: Pick<Parameters<AgentHome["client"]>[0], "agent" | "readOnly">): boolean {
  return may(agent, "calendar") && agent.connections === "all" && !agent.glance && !readOnly;
}

/** Adds, changes or deletes one Google event for Remy or a bot, and shows every window what came of it. */
async function eventByAgent(host: AgentHost, state: AgentState, job: Parameters<AgentHome["client"]>[0], edit: EventEdit, signal?: AbortSignal): Promise<{ ok: boolean; text: string; unsure?: boolean }> {
  if (!changesEvents(job)) return { ok: false, text: `${job.agent.name} can't change his calendar any more.` };
  const { home, timeZone } = await state.coreSeat();
  const { google } = await host.cloudReads(home);
  const by = { ...rows.coreBy(job.agent, job.run, host.core().store), gone: host.gone() }, thing = { id: edit.event, calendar: edit.calendar, title: edit.title };
  const show = async (item?: ActivityItem) => {
    if (google) {
      host.calendar.forget(google);
      await host.feed.moved("googlecalendar", google.key).catch(() => {});
      await host.feedChanged(home);
    }
    await Promise.all(host.homeCtx.getWebSockets().filter((ws) => state.reachable(ws)).map((ws) => host.changed(ws, home, timeZone, item, ["calendar"])));
  };
  try {
    const press = eventPress({ ...edit, ...onGoogle(google, edit) }, Date.now());
    const { item, half } = await state.eventEdits[edit.gone ? "remove" : "save"](google!, press, timeZone, () => signal?.aborted === true);
    host.did(rows.planned("calendar", item, undefined, thing), by);
    host.homeCtx.waitUntil(show(item));
    return half ? { ok: false, unsure: true, text: `The new dates of "${edit.title}" are saved, but the old ones from then on may still be there too. Look at the agenda, and offer to delete the old ones from that date on.` } : { ok: true, text: `${item.text}.` };
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    const unsure = error instanceof Unconfirmed;
    if (unsure) {
      host.did(rows.notPlanned("calendar", thing, true, edit.gone ? "delete" : edit.event ? "update" : "create"), by);
      host.homeCtx.waitUntil(show());
    }
    return { ok: false, text: error.message, ...(unsure ? { unsure } : {}) };
  }
}
