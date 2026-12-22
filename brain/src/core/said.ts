import { affirmative } from "../agent.ts";
import { TAP_TO_APPROVE } from "../app-voice.ts";
import type { About, CoreCommand } from "../core-contract.ts";
import { declines, stopsCalls } from "../runs.ts";
import { spoken } from "../tools/web-search.ts";
import type { Core, Listener } from "./core.ts";
import { CoreError } from "./store.ts";
import { BRAIN_RUNNER, isActive } from "./work.ts";

/** Where what he says goes: the thread on his screen, or what a new one is about; null for a new one about nothing. */
export type Talk = string | About | null;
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
  /** Nobody listens for the answer any more. The work goes on. */
  over(): boolean;
}

/** The microphone closes after 60 seconds with no answer, so he hears that it goes on before that. */
export const SAID_MS = 45_000;
const STILL = "I'm still working on it. You'll find the answer in the conversation.";
const LONGEST = 1200;

/** Every run in `thread` and under it that is still going. */
const going = ({ work, store }: Core, thread: string) => {
  const runs = store.all("run", { thread });
  return [...new Map([...runs, ...runs.flatMap((run) => work.under(run.id))].map((run) => [run.id, run])).values()].filter(isActive);
};

/** Whether his words are for this thread. Hanging up, stopping everything, and a stop with nothing going here are Chat's to answer. */
export const forThread = (core: Core, text: string, talk: Talk) =>
  !stopsCalls(text) && (!stopsCalls(text, true) || (typeof talk === "string" && going(core, talk).length > 0));

/**
 * What he said out loud, put into the conversation he is looking at as if he had typed it, and what to say back. It can
 * stop work and turn a request down, but it approves nothing.
 */
export async function said(core: Core, { id, text, talk, node, shows, aloud, over }: Asked, wait = SAID_MS): Promise<Heard | undefined> {
  const { store } = core;
  const key = `${node}:said:${id}`;
  const change = (command: CoreCommand) => {
    const reply = core.handle({ type: "core.change", id, key: `said:${id}`, command }, node);
    if (reply.type === "error") throw new CoreError(reply.code, reply.error);
    return reply;
  };
  /** What this same request already did, when it was sent again. */
  const again = store.answered(key);
  if (again?.op === "run.stop") return { state: "done", text: "I stopped that." };
  const before = again?.op === "request.answer" ? store.get("request", again.answer.made)?.thread : again?.answer.made as string | undefined;
  const here = before ?? (typeof talk === "string" && store.get("thread", talk) ? talk : undefined);
  const thread = here ?? `thr_said_${id}`;
  const his = again && store.events(thread, { limit: 200 }).events.filter(({ body }) =>
    again.op === "request.answer" ? body.type === "request" && body.request === again.answer.made : body.type === "message" && body.from === "me" && body.text === text).at(-1);
  const from = again ? his?.seq ?? 0 : store.head(thread);
  const open = store.all("request", { state: ["open"], thread });
  if (!again) try {
    if (here && stopsCalls(text, true)) {
      const { title } = store.need("thread", here);
      const { unconfirmed } = change({ op: "run.stop", thread: here }) as { unconfirmed?: string[] };
      return { state: "done", text: `${unconfirmed?.length ? "Stopping" : "Stopped"} “${title}”.` };
    }
    const approvals = open.filter(({ kind }) => kind === "approval");
    if (approvals.length && affirmative(text)) return { state: "done", text: TAP_TO_APPROVE };
    const no = approvals.length > 0 && declines(text, [], true);
    if (no && open.length > 1) return { state: "done", text: "More than one thing is waiting there, so I left them all. Tap No on the one you mean." };
    shows(thread);
    if (no) change({ op: "request.answer", request: approvals[0].id, yes: false });
    else if (here) change({ op: "thread.send", thread, text });
    else core.change((work) => {
      work.createThread({ id: thread, text, ...(talk && typeof talk === "object" ? { about: talk } : {}) });
      work.say(thread, text, "me");
      work.startRun(thread, { text });
      store.keep(key, "thread.create", { made: thread });
    });
  } catch (error) {
    if (error instanceof CoreError) return { state: "error", text: error.message };
    throw error;
  }
  const old = new Set(again ? [] : open.map((request) => request.id));
  const mine = core.work.activeRuns(thread).map((run) => run.id);
  for (const run of mine) aloud.add(run);
  let changed = () => {};
  const listener: Listener = { changed: () => changed() };
  core.listeners.add(listener);
  try {
    for (const until = Date.now() + wait; ;) {
      if (over()) return undefined;
      const heard = answer(core, thread, from, old);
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
    for (const run of mine) aloud.delete(run);
  }
}

/** What came of it, once there is something to tell him: a new request, an end, or an agent that said something and now waits for its helpers. */
function answer({ store, work, agents }: Core, thread: string, from: number, old: ReadonlySet<string>): Heard | undefined {
  if (!store.get("thread", thread)) return { state: "done", text: "That conversation is gone." };
  const asked = store.all("request", { state: ["open"], thread }).find((request) => !old.has(request.id));
  if (asked?.kind === "approval") return { state: "confirm", text: `This needs your yes first: ${asked.title.replace(/[.?!]$/, "")}.` };
  if (asked) return { state: "done", text: (asked.questions ?? []).map(({ text, options }) => [text, options?.join(", ")].filter(Boolean).join(" ")).join(" ") };
  const active = work.activeRuns(thread);
  const { events } = store.events(thread, { limit: 200 });
  const words = events.flatMap(({ seq, body }) => (seq > from && body.type === "message" && body.from === "agent" ? [body.text] : [])).at(-1);
  if (active.length) return words && active.every((run) => run.runner === BRAIN_RUNNER && run.state !== "queued" && !agents?.busy(run)) ? { state: "done", text: short(words) } : undefined;
  const last = store.all("run", { thread }).sort((a, b) => (a.ended_at ?? 0) - (b.ended_at ?? 0)).at(-1);
  if (last?.state === "failed") return { state: "error", text: last.reason ?? "That didn't work." };
  if (last?.state === "stopped") return { state: "done", text: "That was stopped." };
  return { state: "done", text: words ? short(words) : "Done." };
}

function short(words: string): string {
  const text = spoken(words);
  if (text.length <= LONGEST) return text;
  const cut = text.slice(0, LONGEST);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(". ") + 1, cut.lastIndexOf(" ")))} The rest is in the conversation.`;
}
