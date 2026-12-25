import { affirmative } from "../agent.ts";
import { TAP_TO_APPROVE } from "../app-voice.ts";
import type { About, Request, Run } from "../core-contract.ts";
import { callStop, declines, stopsEverything, stopsThis } from "../runs.ts";
import { spoken } from "../tools/web-search.ts";
import { scheduleThread } from "./agents.ts";
import { inbound } from "./commands.ts";
import type { Core, Listener } from "./core.ts";
import { CoreError, type CoreStore } from "./store.ts";
import { BRAIN_RUNNER, isActive, tookBy, type Work } from "./work.ts";

/** Where what he says goes: the thread on his screen, or what a new one is about; null for a new one about nothing. */
export type Talk = string | About | null;
/** What a window's `core.watch` says about it, without `to` for Chat, and its name for when he moved there. */
export interface Aim { to?: Talk; aim?: string }
/** Undefined when the message will be refused. */
export function watches(message: unknown): Aim | undefined {
  const { success, data } = inbound.safeParse(message);
  return success && data.type === "core.watch" ? (data.talk === undefined ? {} : { to: data.talk as Talk, aim: data.aim }) : undefined;
}
/** Said to him for a spoken request. */
export interface Heard { state: "done" | "error"; text: string }
interface Asked {
  id: string; text: string;
  /** The install he spoke on. */
  node: string;
  /** The thread his words go to, before anything in it changes. */
  shows(thread: string): void;
  /** The runs whose words are read to him. */
  aloud: Set<string>;
  /** He stopped this request, so what it started stops too. */
  stop: AbortSignal;
  /** The home is gone. */
  gone(): boolean;
}
/** How things were as he spoke, so that whatever happens before his words are handled doesn't change what they mean. `open`: what waited for him. `runs` is missing when his last words are still on their way to that thread. */
interface Spoke { thread: string; about?: About; there: boolean; open: string[]; cards: number; runs?: string[] }
/** What one request did, kept so that sending it again does nothing more. `command` is how his words were handed to work that was already going. */
type Did = { reply: string } | { stopped: string[]; title: string } | { thread: string; run: string; command?: string; from: number; old: string[] };

/** The microphone closes after 60 seconds with no answer, so he hears that it goes on before that. */
export const SAID_MS = 45_000;
/** How long a Stop waits to hear that the work has ended before he is told that it hasn't said so. */
const STOP_MS = 1500;
const STILL = "I'm still working on it. You'll find the answer in the conversation.";
const WAITS = "It's waiting for you. You'll find what it needs in the conversation.";
const STOPPED = "Okay, I stopped.";
const CANCELED = "That was canceled before it did anything.";
const FINISHED = "That had already finished.";
const GONE = "That conversation is gone.";
const LONGEST = 1200;
const YES = /^(?:(?:ok(?:ay)?|um+|uh+|well|hey remy|remy)[, ]+)*(?:yes|yeah|yep|yup|sure|absolutely|of course|sounds good|please do|go ahead|go for it|do it|send it|allow|i approve|approved?|confirm(?:ed)?)\b/i;
/** Put before what he says to work on a device, since that may ask for his yes before it reads this. The Brain's own runs know (`VOICE_NOTE`). */
const ALOUD = "[He said this out loud. It isn't a yes to anything that waits for his approval: only his tap is.]\n";
/** Words that sound like a yes, however they go on. */
const saysYes = (text: string) => affirmative(text) || YES.test(text.trim());

const keyOf = (node: string, id: string) => `${node}:said:${id}`;
/** Every run that a Stop on `thread` reaches and that is still going, its own first. */
const going = (work: Work, thread: string) =>
  [...new Map(work.stopsWith(thread).flatMap((id) => [work.store.need("run", id), ...work.under(id)]).map((run) => [run.id, run])).values()].filter(isActive).sort((a, b) => Number(b.thread === thread) - Number(a.thread === thread));
/** What waits for him in `thread`. A bot that asks before each scheduled run asks for the thread that run will go in. */
const waiting = ({ store }: Work, thread: string) =>
  store.all("request", { state: ["open"] }).filter((request) => (request.thread ? request.thread === thread : request.agent !== undefined && scheduleThread(store, request.agent) === thread));

/**
 * Decides, as his words arrive, which thread they go to; undefined for Chat. `coming`: words he said
 * earlier are still on their way there. With a `phone`, stopping calls, and always stopping everything and a stop with nothing to stop here are Chat's to answer. The same
 * request sent again keeps its first answer.
 */
export function takes({ store, work }: Core, node: string, id: string, text: string, talk: Talk | undefined, coming: (thread: string) => boolean, phone = false): { thread: string; first: boolean } | undefined {
  const key = `${keyOf(node, id)}:at`;
  const before = store.answered(key)?.answer as Partial<Spoke> | undefined;
  if (before) return before.thread === undefined ? undefined : { thread: before.thread, first: false };
  const here = typeof talk === "string" ? talk : undefined;
  const there = here !== undefined && store.get("thread", here) !== undefined;
  const next = here !== undefined && coming(here);
  const open = there ? waiting(work, here) : [], runs = there ? going(work, here).map((run) => run.id) : [];
  const cards = open.filter(({ kind }) => kind === "approval").length;
  const chat = talk === undefined || stopsEverything(text) || (phone && callStop(text) !== undefined) || (stopsThis(text) && !next && !runs.length && !cards);
  // Another install may have used the same id.
  const fresh = `thr_said_${id}`, made = store.get("thread", fresh) || coming(fresh) ? `thr_said_${crypto.randomUUID()}` : fresh;
  const spoke: Partial<Spoke> = chat ? {} : { thread: there || next ? here : made, ...(talk && typeof talk === "object" ? { about: talk } : {}), there, open: open.map((request) => request.id), cards, ...(next ? {} : { runs }) };
  store.change(() => store.keep(key, "said", spoke));
  return spoke.thread === undefined ? undefined : { thread: spoke.thread, first: true };
}

/** Whether this is the first time his "stop everything" arrives, so that sending it again reaches nothing newer. */
export function stopsOnce({ store }: Core, node: string, id: string): boolean {
  const key = `${node}:stop:${id}`;
  if (store.answered(key)) return false;
  store.change(() => store.keep(key, "said", true));
  return true;
}

/** Words that won't reach the thread keep this as their answer, also when they are sent again. */
export function drops({ store }: Core, node: string, id: string, reply = CANCELED): void {
  const key = keyOf(node, id);
  if (!store.answered(key)) store.change(() => store.keep(key, "said", { reply }));
}

/**
 * What he said out loud, put into the conversation `takes` chose as if he had typed it, and what to say back. It can
 * stop work and turn a request down, but it approves nothing.
 */
export async function said(core: Core, asked: Asked, wait = SAID_MS): Promise<Heard | undefined> {
  const { store } = core;
  const { id, text, node, aloud, stop, gone } = asked;
  const key = keyOf(node, id);
  if (stop.aborted) drops(core, node, id);
  let did: Did;
  try {
    did = store.answered(key)?.answer ?? core.change((work) => {
      const next = act(work, asked, store.answered(`${key}:at`)!.answer);
      store.keep(key, "said", next);
      return next;
    }).value;
  } catch (error) {
    if (error instanceof CoreError) return { state: "error", text: error.message };
    throw error;
  }
  if (!("run" in did) || stopOf(store, key)) return stands(core, node, id, gone);

  const words = did;
  let run = did.run;
  aloud.add(run);
  try {
    await until(core, wait, () => {
      const now = holder(store, words);
      if (now !== run) {
        aloud.delete(run);
        aloud.add(run = now);
      }
      return gone() || stop.aborted || answer(core, words, run);
    }, stop);
    if (stop.aborted && !gone()) stopsLate(core, node, id);
    return await stands(core, node, id, gone);
  } finally {
    aloud.delete(run);
  }
}

/** The run that has his words now: others may have taken over from the one that got them first. */
function holder(store: CoreStore, { run, command }: Extract<Did, { run: string }>): string {
  let now = (command && tookBy(store, command)) || run;
  for (let next; (next = tookBy(store, now));) now = next;
  return now;
}

/** What one request was told to stop, once it was: what was going in the thread for a spoken Stop, else the run that took its words. */
function stopOf(store: CoreStore, key: string): { runs: string[]; title?: string } | undefined {
  const did: Did | undefined = store.answered(key)?.answer;
  if (did && "stopped" in did) return { runs: did.stopped, title: did.title };
  const runs: string[] | undefined = store.answered(`${key}:stop`)?.answer;
  return runs && { runs };
}

/** Stops these runs and every run under them, and gives each one whose end he is told about. */
const stopAll = (work: Work, runs: string[]) => [...new Set([...runs, ...work.stopRuns(runs).map(({ id }) => id)])];

/** Stops `run` for the request that began it, and keeps which runs were told, so what became of them can be said again. */
function stopFor(work: Work, key: string, run: string): void {
  const told = stopAll(work, [run]);
  if (!stopOf(work.store, key)) work.store.keep(`${key}:stop`, "said", told);
}

/** Stops what one spoken request began, also when nothing waits for its answer any more: the Brain restarted, or he was already told that it goes on. Words the Brain restarted before handling do nothing any more. */
export function stopsLate(core: Core, node: string, id: string): void {
  const { store } = core, key = keyOf(node, id);
  const did: Did | undefined = store.answered(key)?.answer;
  if (!did && store.answered(`${key}:at`)?.answer.thread) return drops(core, node, id);
  if (!did || !("run" in did) || stopOf(store, key)) return;
  const run = holder(store, did);
  if (store.get("run", run)) core.change((work) => stopFor(work, key, run));
}

/** What to tell him about one request as its work stands now, however often he asks. What it stopped gets a moment to end first. Undefined when it isn't known here. */
export async function stands(core: Core, node: string, id: string, gone: () => boolean): Promise<Heard | undefined> {
  const { store } = core, key = keyOf(node, id);
  const did: Did | undefined = store.answered(key)?.answer;
  if (!did || gone()) return undefined;
  if ("reply" in did) return { state: "done", text: did.reply };
  const stop = stopOf(store, key);
  if (!stop) {
    if (!("run" in did)) return undefined;
    const run = holder(store, did);
    return answer(core, did, run) ?? { state: "done", text: store.get("run", run)?.state === "needs_you" ? WAITS : STILL };
  }
  const { runs, title } = stop, it = title ? `“${title}”` : "it";
  const left = () => runs.some((name) => [store.get("run", name), ...core.work.under(name)].some((run) => run && isActive(run)));
  await until(core, STOP_MS, () => gone() || !left() || undefined);
  if (gone()) return undefined;
  if (left()) return { state: "done", text: `I told ${it} to stop, but it hasn't said that it has, so it may still be going.` };
  const now = runs.flatMap((name) => store.get("run", name) ?? []);
  if (!now.some(({ id }) => id === runs[0])) return { state: "done", text: GONE };
  const failed = now.find(({ state }) => state === "failed");
  const doubt = failed ? failed.reason ?? "It ended with an error." : now.length < runs.length ? "Part of it was deleted since." : undefined;
  if (doubt) return { state: "done", text: `I can't say that ${it} stopped. ${doubt}` };
  if (now.some(({ state }) => state === "stopped")) return { state: "done", text: title ? `Stopped “${title}”.` : STOPPED };
  return { state: "done", text: title ? `“${title}” had already finished.` : FINISHED };
}

/** The first thing `found` gives as the core changes, or undefined after `ms`. */
async function until<T>(core: Core, ms: number, found: () => T | undefined | false, stop?: AbortSignal): Promise<T | undefined> {
  let wake = () => {};
  const listener: Listener = { changed: () => wake() };
  const stopped = () => wake();
  core.listeners.add(listener);
  stop?.addEventListener("abort", stopped);
  try {
    for (const end = Date.now() + ms; ;) {
      const value = found();
      if (value) return value;
      const left = end - Date.now();
      if (left <= 0) return undefined;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(500, left));
        wake = () => { clearTimeout(timer); resolve(); };
      });
    }
  } finally {
    core.listeners.delete(listener);
    stop?.removeEventListener("abort", stopped);
  }
}

function act(work: Work, { text, shows }: Asked, { thread, about, there, open: seen, cards: had, runs }: Spoke): Did {
  const { store } = work;
  work.expire();
  const here = store.get("thread", thread);
  if (there && !here) return { reply: GONE };
  if (stopsThis(text) && (!runs || runs.length)) {
    if (!here) return { reply: "Nothing was going there, so there was nothing to stop." };
    const now = going(work, thread);
    const mine = runs ? now.filter((run) => runs.includes(run.id)) : now;
    if (mine.length) {
      return { stopped: stopAll(work, mine.map((run) => run.id)), title: here.title };
    }
    return { reply: `“${here.title}” had already finished.${now.length ? " Something newer is going there now. Say stop again to stop that too." : ""}` };
  }
  const open = here ? waiting(work, thread) : [];
  const cards = open.filter(({ kind }) => kind === "approval");
  const card = cards.find((request) => seen.includes(request.id));
  const no = (had > 0 || cards.length > 0) && declines(text, [], true);
  if (no && (open.length > 1 || seen.length > 1)) return { reply: "More than one thing was waiting there, so I changed nothing. Tap No on the one you mean." };
  if (no && !card) return { reply: cards.length ? "That came up while you were speaking, so I left it. Say no again if you mean that one." : "That was already settled, so I changed nothing." };
  // Only a clear no gets past a card: anything else might be meant, or taken, as a yes.
  if (!no && cards.length) return { reply: saysYes(text) ? TAP_TO_APPROVE : `That has to wait, because something there needs your tap first: ${cards[0].title.replace(/[.?!]$/, "")}. Tap it, or say no, and then tell me again.` };
  if (!no && had) return { reply: "What was waiting there has gone, so I did nothing. Say it again if you still want it." };
  if (here && !(open.length && seen.length) && saysYes(text) && (!runs || runs.length || work.activeRuns(thread).length)) return { reply: "Nothing there waits for a yes right now, so I didn't pass that on." };
  shows(thread);
  const from = store.head(thread);
  if (no) {
    const { id: request, run } = card!;
    work.answer(request, { yes: false });
    return run ? { thread, run, from, old: [] } : { reply: "Okay, I won't." };
  }
  const old = open.map((request) => request.id);
  if (!here) work.createThread({ id: thread, text, ...(about ? { about } : {}) });
  const taker = work.taker(thread);
  const said = work.say(thread, text, "me", taker);
  const command = taker && work.steer(taker, taker.runner === BRAIN_RUNNER ? text : ALOUD + text, said);
  return { thread, run: (taker ?? work.startRun(thread, { text, said })).id, ...(command ? { command } : {}), from, old };
}

/** What came of it, once there is something to tell him: a new request, an end, or an agent that said something and now waits for its helpers. */
function answer({ store, agents, work }: Core, { thread, from, old }: Extract<Did, { run: string }>, name: string): Heard | undefined {
  const run = store.get("run", name);
  if (!run) return { state: "done", text: GONE };
  // It hasn't read everything he added yet, and that takes back what it asked before.
  if (isActive(run) && !run.stopping && store.ordersFor(name).some(({ op }) => op === "message")) return undefined;
  const asked = store.all("request", { state: ["open"], thread }).find((request) => !old.includes(request.id) && (request.run ?? name) === name);
  if (asked) return asks(asked);
  if (run.stopping) return work.goesOn(name) ? undefined : { state: "done", text: "It's stopping." };
  const { events } = store.events(thread, { run: name, limit: 200 });
  const words = events.flatMap(({ seq, body }) => (seq > from && body.type === "message" && body.from === "agent" ? [body.text] : [])).at(-1);
  if (isActive(run)) return words && idle(run, agents) ? { state: "done", text: short(words) } : undefined;
  if (run.state === "failed") return { state: "error", text: run.reason ?? "That didn't work." };
  if (run.state === "stopped") return { state: "done", text: "That was stopped." };
  return { state: "done", text: words ? short(words) : "Done." };
}

/** It waits for its helpers, not for a turn. */
const idle = (run: Run, agents: Core["agents"]) => run.runner === BRAIN_RUNNER && run.state === "running" && agents !== undefined && !agents.busy(run);

const asks = ({ kind, title, questions = [] }: Request): Heard => kind === "approval"
  ? { state: "done", text: `This needs your tap first: ${title.replace(/[.?!]$/, "")}.` }
  : { state: "done", text: questions.map(({ text, options }) => [text, options?.join(", ")].filter(Boolean).join(" ")).join(" ") };

function short(words: string): string {
  const text = spoken(words);
  if (text.length <= LONGEST) return text;
  const cut = text.slice(0, LONGEST);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(". ") + 1, cut.lastIndexOf(" ")))} The rest is in the conversation.`;
}
