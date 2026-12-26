import { type AgentInputItem, assistant, user } from "@openai/agents";
import type { SpokenLine } from "../app-voice.ts";
import { passportInput, passportNumberInput } from "../mail-research.ts";
import { appCorrection, OpenExchanges, openRequest } from "../open-item.ts";
import {
  callStop, type Control, control, editIdentity, freeSlot, listed, midStep, sendRoles, steeringTask,
  stopsEverything, stopsThis,
} from "../runs.ts";
import { HISTORY_TTL_MS } from "./constants.ts";
import { attached, named, trySend } from "./helpers.ts";
import type { Run } from "./types.ts";
import type { AnswerHost } from "./answer-precheck.ts";

interface ChatHost extends Pick<AnswerHost,
  | "appendHistory" | "bots" | "cancelReceipt" | "core" | "hangUp" | "hasCore" | "homeCtx" | "memoryFor" | "outlives"
  | "outliving" | "receiptDone" | "replyKept" | "runs" | "runStopped" | "say" | "schedule" | "steeringRuns"
  | "stopRun" | "transcript" | "usesCore" | "working"
> {
  readonly openExchanges: OpenExchanges;
  dropCalls(run?: string): void;
}

/** Whether these words tell Remy to stop something: what he is looking at, everything, a call, or work in Chat that he names. More than four words after "don't call" count as a request. */
export function stops(host: ChatHost, text: unknown): boolean {
  if (typeof text !== "string" || text.length > 200) return false;
  const calls = callStop(text);
  return stopsThis(text) || stopsEverything(text) || (calls !== undefined && (calls.who ?? "").split(/\s+/).length <= 4) || control(text, host.steeringRuns())?.kind === "stop";
}

export async function history(host: ChatHost): Promise<AgentInputItem[]> {
  const at = (await host.homeCtx.storage.get<number>("historyAt")) ?? 0;
  if (Date.now() - at <= HISTORY_TTL_MS) return (await host.homeCtx.storage.get<AgentInputItem[]>("history")) ?? [];
  await host.homeCtx.storage.delete(["history", "historyAt"]);
  return [];
}

/**
 * A newer request takes over `run`: it ends without a word, and its label and colour are free to carry on. The node
 * hears it ended, so its cursor leaves and the apps it held are free even when the newer request takes another slot.
 */
export function replace(host: ChatHost, run: Run, ws: WebSocket, text?: string) {
  const editOf = text ? editIdentity(run, text) : undefined;
  const sendHints = editOf ? sendRoles(run) : [];
  run.replaced = true;
  host.dropCalls(run.id);
  host.cancelReceipt(run.id);
  run.turn.abort.abort();
  host.runs.delete(run.id);
  ws.send(JSON.stringify({ type: "ended", id: run.id }));
  for (const other of host.homeCtx.getWebSockets()) if (run.on.has(attached(other).conn ?? "")) other.send(JSON.stringify({ type: "ended", id: run.id }));
  return { label: editOf?.label ?? steeringTask(run).label, slot: run.slot, sendHints, editOf };
}

/** Answers a request without starting a run: what was said and the reply go to the chat and the conversation. `local`: extra reply fields only the asking device sees, never the transcript or history (a Mac's on-device speech). */
export async function say(host: ChatHost, ws: WebSocket, id: string, text: string, via: "voice" | "typed" | undefined, reply: string, modelHistory = true, quiet = false, local?: Record<string, unknown>): Promise<void> {
  if (host.outlives(ws)) ws = host.outliving(ws);
  const asked = host.transcript.add({ who: "you", via, text });
  ws.send(JSON.stringify({ type: "turn", turn: asked }));
  const answer = host.transcript.add({ who: "remy", text: reply });
  ws.send(JSON.stringify({ type: "turn", turn: answer }));
  if (modelHistory) await host.appendHistory([user(text), assistant(reply)]);
  await host.schedule();
  host.receiptDone(id, "done");
  host.replyKept(ws, id, { text: reply, state: "done", ms: 0, actions: [], ...(quiet ? { quiet: true } : {}), ...local }, asked.id, answer);
}

/** What he and Remy's voice said without a request joins the same chat, history and memory a typed exchange does. */
export async function keepSpoken(host: ChatHost, ws: WebSocket, lines: SpokenLine[]): Promise<void> {
  if (lines.some(({ text }) => passportNumberInput(text))) return;
  const turns = lines.map(({ who, text }) => host.transcript.add({ who, ...(who === "you" ? { via: "voice" as const } : {}), text }));
  for (const turn of turns) ws.send(JSON.stringify({ type: "turn", turn }));
  const passport = lines.some(({ text }) => passportInput(text));
  if (!passport) await host.appendHistory(lines.map(({ who, text }) => who === "you" ? user(text) : assistant(text)));
  if (!passport && (await host.homeCtx.storage.get<boolean>("learning")) !== false) {
    const { home, timeZone } = attached(ws);
    const exchange = host.memoryFor(home).learn(lines.map(({ who, text }) => `${who === "you" ? "user" : "assistant"}: ${text}`).join("\n"), timeZone ?? "America/Los_Angeles", []);
    if (exchange) host.transcript.learned(turns.map(({ id }) => id), exchange);
  }
  await host.schedule();
}

/**
 * Tells each node that runs several at once that `run` was stopped, so a step it has queued but not started never
 * starts: the node hears nothing else about the run until its call returns. A node that doesn't know the run ignores it.
 */
export function runStopped(host: ChatHost, run: string): void {
  for (const socket of host.homeCtx.getWebSockets()) {
    if (attached(socket).runs !== true) continue;
    trySend(socket, { type: "run.stopped", id: run });
  }
}

/** Waits until `run` is the first still waiting and a place is free, then takes it. A stopped run stops waiting. */
export async function place(host: ChatHost, run: Run, limit: number, waiting: (ahead: number) => void): Promise<void> {
  const { signal } = run.turn.abort;
  for (let told = -1; run.queued && !signal.aborted;) {
    const ahead = [...host.runs.values()].filter((other) => other.queued && !other.turn.abort.signal.aborted).indexOf(run);
    const taken = [...host.working().map(({ slot }) => slot), ...host.bots.slots];
    if (!ahead && taken.length < limit) {
      run.queued = undefined;
      run.waited = true;
      run.slot = freeSlot(taken, limit) ?? 0;
      break;
    }
    if (ahead !== told) waiting(told = ahead);
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 1000);
      run.wake = () => { clearTimeout(timer); resolve(); };
      signal.addEventListener("abort", run.wake, { once: true });
    });
  }
  run.wake = undefined;
}

export function stopRun(host: ChatHost, run: Run) {
  host.dropCalls(run.id);
  host.cancelReceipt(run.id);
  run.quiet = true;
  run.stopped = true;
  run.turn.abort.abort();
  host.runStopped(run.id);
}

/** Stops the work in every thread and says so; "" when there was none. */
function stopThreads(host: ChatHost, ws: WebSocket): string {
  if (!host.usesCore(ws) || !host.hasCore()) return "";
  const going = host.core().work.activeRuns();
  if (!going.length) return "";
  const waiting = host.core().change((work) => work.stopRuns(going.map(({ id }) => id))).value.filter((run) => run.depth === 0 || !going.some(({ id }) => id === run.parent));
  const names = waiting.slice(0, 3).map(({ title }) => `“${title}”`);
  return waiting.length ? `Stopping ${listed(waiting.length > 3 ? [...names, `${waiting.length - 3} more`] : names)}.` : going.length === 1 ? `Stopped “${going[0].title}”.` : `Stopped ${going.length} pieces of work.`;
}

/** "Stop everything" while a card waits in Chat reaches the threads and calls too. */
export async function stopsRest(host: ChatHost, ws: WebSocket): Promise<string> {
  return [stopThreads(host, ws), await host.hangUp(ws, {})].filter(Boolean).join(" ");
}

/** A spoken stop or progress question about the runs going now, answered from their state. */
export async function steer(host: ChatHost, ws: WebSocket, id: string, text: string, via: "voice" | "typed" | undefined, steer: Exclude<Control, { kind: "redirect" }>, prefix = "", stopped?: string): Promise<void> {
  if (steer.kind === "keep") return host.say(ws, id, text, via, "I didn't stop anything.");
  if (steer.kind === "clarify") return host.say(ws, id, text, via, "I didn't stop anything. Say “stop” followed by the task name.");
  const runs = steer.runs.map((run) => host.runs.get(run)).filter((run): run is Run => run !== undefined);
  if (steer.kind === "stop") {
    for (const run of runs) host.stopRun(run);
    const calls = callStop(text);
    const threads = [stopsEverything(text) ? stopThreads(host, ws) : "", calls ? await host.hangUp(ws, calls) : ""].filter(Boolean).join(" ");
    if (threads && !runs.length) return host.say(ws, id, text, via, prefix + threads);
    const cut = runs.flatMap((run) => run.turn.midStep ? [{ name: named(run), place: run.turn.midStep }] : []);
    const said = stopped ?? (steer.clarifyExclusion && runs.length === 1
      ? `I stopped the remaining steps for “${steer.clarifyExclusion}”. I couldn’t match the exception. Which task did you want to keep?`
      : steer.clarifyRecipient ? "I held back the remaining steps because I couldn’t verify the destination. Please name the recipient in a new request."
      : runs.length === 1 && runs[0].afterSend ? runs[0].afterSend
      : runs.length === 1 && runs[0].approval?.preparing ? "I stopped before the next send."
      : runs.length > 1 && runs.length === host.runs.size ? `Stopped all ${runs.length}.` : `Stopped ${listed(runs.map(named))}.`);
    return host.say(ws, id, text, via, [prefix + said, cut.length ? midStep(cut, runs.length === 1) : "", threads].filter(Boolean).join(" "));
  }
  const now = Date.now();
  return host.say(ws, id, text, via, runs.map((run) => {
    const minutes = Math.floor((now - run.started) / 60_000);
    const doing = run.status.state !== "thinking" ? run.status.step.charAt(0).toLowerCase() + run.status.step.slice(1) : "thinking";
    const name = named(run);
    return `${name.charAt(0).toUpperCase()}${name.slice(1)}: ${doing}${minutes ? `, ${minutes} min in` : ""}.`;
  }).join(" "));
}

export function admitOpen(host: ChatHost, install: string, id: string, text: string, apps: string[]) {
  const now = Date.now();
  const previous = host.openExchanges.take(install, now);
  if (previous?.id === id) return;
  const correction = appCorrection(text, apps);
  if (correction) {
    const original = correction.app && previous?.turn && host.transcript.get(previous.turn);
    const unresolved = original && openRequest(original.text, []);
    return { appOnly: true, item: correction.app && unresolved ? { label: unresolved.label, app: correction.app } : undefined };
  }
  const request = openRequest(text, apps);
  if (request) return { request, keep: host.openExchanges.begin(install, id, now) };
}
