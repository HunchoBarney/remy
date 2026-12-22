import { affirmative } from "../agent.ts";
import { TAP_TO_APPROVE } from "../app-voice.ts";
import type { About, Request, Run } from "../core-contract.ts";
import { declines, stopsCalls } from "../runs.ts";
import { spoken } from "../tools/web-search.ts";
import { talk as talks } from "./commands.ts";
import type { Core, Listener } from "./core.ts";
import { CoreError } from "./store.ts";
import { BRAIN_RUNNER, isActive, type Work } from "./work.ts";

/** Where what he says goes: the thread on his screen, or what a new one is about; null for a new one about nothing. */
export type Talk = string | About | null;
export const talkOf = (value: unknown): Talk | undefined => talks.safeParse(value).data;
/** Said to him for a spoken request. */
export interface Heard { state: "done" | "confirm" | "error"; text: string }
interface Asked {
  id: string; text: string; talk: Talk;
  /** The install he spoke on. */
  node: string;
  /** The thread his words go to, before anything in it changes. What he says next goes there too. */
  shows(thread: string): void;
  /** The runs whose words are read to him. */
  aloud: Set<string>;
  /** He stopped this request, so what it started stops too. */
  stop: AbortSignal;
  /** The home is gone. */
  gone(): boolean;
}
/** What one request did, kept so that sending it again does nothing more: an answer there and then, or the run that took his words. */
type Did = { reply: string } | { thread: string; run: string; from: number; old: string[] };

/** The microphone closes after 60 seconds with no answer, so he hears that it goes on before that. */
export const SAID_MS = 45_000;
const STILL = "I'm still working on it. You'll find the answer in the conversation.";
const LONGEST = 1200;
const YES = /^(?:(?:ok(?:ay)?|um+|uh+|well|hey remy|remy)[, ]+)*(?:yes|yeah|yep|yup|go ahead|do it|i approve|approved?|confirm(?:ed)?)\b/i;
/** Words that sound like a yes to a card, however they go on. */
const saysYes = (text: string) => affirmative(text) || YES.test(text.trim());

const keyOf = (node: string, id: string) => `${node}:said:${id}`;
/** Every run in `thread` and under it that is still going. */
const going = (work: Work, thread: string) => {
  const runs = work.store.all("run", { thread });
  return [...new Map([...runs, ...runs.flatMap((run) => work.under(run.id))].map((run) => [run.id, run])).values()].filter(isActive);
};
/** What waits for him in `thread`. A bot that asks before each scheduled run asks for its own thread. */
const waiting = (work: Work, thread: string) =>
  work.store.all("request", { state: ["open"] }).filter((request) => (request.thread ? request.thread === thread : request.agent !== undefined && thread === `thr_${request.agent}`));

/** Whether his words are for this thread. Hanging up, stopping everything, and a stop with nothing going here are Chat's to answer. */
export const forThread = ({ store, work }: Core, node: string, id: string, text: string, talk: Talk | undefined) => store.answered(keyOf(node, id)) !== undefined
  || (talk !== undefined && !stopsCalls(text) && (!stopsCalls(text, true) || (typeof talk === "string" && going(work, talk).length > 0)));

/**
 * What he said out loud, put into the conversation he is looking at as if he had typed it, and what to say back. It can
 * stop work and turn a request down, but it approves nothing.
 */
export async function said(core: Core, asked: Asked, wait = SAID_MS): Promise<Heard | undefined> {
  const { store } = core;
  const { id, text, node, aloud, stop, gone } = asked;
  const key = keyOf(node, id);
  let did: Did;
  try {
    did = store.answered(key)?.answer ?? core.change((work) => {
      const next = act(work, asked);
      store.keep(key, "said", next);
      return next;
    }).value;
  } catch (error) {
    if (error instanceof CoreError) return { state: "error", text: error.message };
    throw error;
  }
  if ("reply" in did) return { state: "done", text: did.reply };

  let run = did.run;
  aloud.add(run);
  let changed = () => {};
  const wake = () => changed();
  const listener: Listener = { changed: wake };
  core.listeners.add(listener);
  stop.addEventListener("abort", wake);
  try {
    for (const until = Date.now() + wait; ;) {
      if (gone()) return undefined;
      if (stop.aborted) {
        if (store.get("run", run)) core.change((work) => work.stopRuns([run]));
        return { state: "done", text: "Okay, I stopped." };
      }
      const next = successor(core, did.thread, run, text);
      if (next) {
        aloud.delete(run);
        aloud.add(run = next);
      }
      const heard = answer(core, did, run);
      if (heard) return heard;
      const left = until - Date.now();
      if (left <= 0) return { state: "done", text: STILL };
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(500, left));
        changed = () => { clearTimeout(timer); resolve(); };
      });
    }
  } finally {
    core.listeners.delete(listener);
    stop.removeEventListener("abort", wake);
    aloud.delete(run);
  }
}

function act(work: Work, { id, text, talk, shows }: Asked): Did {
  const { store } = work;
  work.expire();
  const here = typeof talk === "string" ? store.get("thread", talk) : undefined;
  const thread = here?.id ?? `thr_said_${id}`;
  if (here && stopsCalls(text, true)) {
    const left = work.stopRuns(store.all("run", { thread }).map((run) => run.id));
    return { reply: `${left.length ? "Stopping" : "Stopped"} “${here.title}”.` };
  }
  const open = waiting(work, thread);
  const approvals = open.filter(({ kind }) => kind === "approval");
  if (approvals.length && saysYes(text)) return { reply: TAP_TO_APPROVE };
  // Said just before a card opens, a yes would reach the agent as words and take the card away.
  if (here && !open.length && affirmative(text) && work.activeRuns(thread).length) return { reply: "Nothing there waits for a yes right now." };
  const no = approvals.length > 0 && declines(text, [], true);
  if (no && open.length > 1) return { reply: "More than one thing is waiting there, so I left them all. Tap No on the one you mean." };
  shows(thread);
  const from = store.head(thread);
  if (no) {
    const [{ id: request, run }] = approvals;
    work.answer(request, { yes: false });
    return run ? { thread, run, from, old: [] } : { reply: "Okay, I won't." };
  }
  const old = open.map((request) => request.id);
  if (!here) work.createThread({ id: thread, text, ...(talk && typeof talk === "object" ? { about: talk } : {}) });
  const taker = work.taker(thread);
  work.say(thread, text, "me", taker);
  if (taker) work.steer(taker, text);
  return { thread, run: (taker ?? work.startRun(thread, { text })).id, from, old };
}

/** The run that took his words when `name` ended before it read them. */
function successor({ store }: Core, thread: string, name: string, text: string): string | undefined {
  const run = store.get("run", name);
  if (!run || isActive(run)) return undefined;
  return store.all("run", { thread }).find((next) => next.id !== name && next.created_at >= run.ended_at! && store.body(next.id).split("\n\n").includes(text))?.id;
}

/** What came of it, once there is something to tell him: a new request, an end, or an agent that said something and now waits for its helpers. */
function answer({ store, agents }: Core, { thread, from, old }: Extract<Did, { run: string }>, name: string): Heard | undefined {
  const run = store.get("run", name);
  if (!run) return { state: "done", text: "That conversation is gone." };
  const asked = store.all("request", { state: ["open"], thread }).find((request) => !old.includes(request.id) && (request.run ?? name) === name);
  if (asked) return asks(asked);
  if (run.stopping) return { state: "done", text: "It's stopping." };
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
  ? { state: "confirm", text: `This needs your yes first: ${title.replace(/[.?!]$/, "")}.` }
  : { state: "done", text: questions.map(({ text, options }) => [text, options?.join(", ")].filter(Boolean).join(" ")).join(" ") };

function short(words: string): string {
  const text = spoken(words);
  if (text.length <= LONGEST) return text;
  const cut = text.slice(0, LONGEST);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(". ") + 1, cut.lastIndexOf(" ")))} The rest is in the conversation.`;
}
