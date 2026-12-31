import { Refusal } from "../calendar.ts";
import type { Core } from "../core/core.ts";
import { BRAIN_RUNNER, isCallThread, REMY_AGENT } from "../core/states.ts";
import type * as rows from "../did.ts";
import { checkedPlace } from "../location.ts";
import { passportInput } from "../mail-research.ts";
import { type Memory, saved, SECRETS, type SqlMemory } from "../memory.ts";
import type { Quick } from "../quick.ts";
import type { Transcript } from "../transcript.ts";
import type { Forecast, Place } from "../weather.ts";
import { MEMORY_PAGE } from "./constants.ts";
import { attached } from "./helpers.ts";
import type { Run } from "./types.ts";
import type { WindowContext, WindowInputMessage } from "./window-shared.ts";

type MemoryWindowMessage = Extract<
  WindowInputMessage,
  { type: "history.get" | "history.delete" | "weather.get" | "place.set" | "quick.pin" | "quick.remove" | "memory.list" | "memory.remember" | "memory.update" | "memory.forget" | "memory.learning" | "did.get" }
>;

interface WindowMemoryHost {
  hasCore(): boolean;
  core(): Core;
  readonly homeCtx: DurableObjectState;
  readonly transcript: Transcript;
  readonly quick: Quick;
  readonly facts: SqlMemory;
  readonly record: rows.DidLog;
  runs: Map<string, Run>;
  deletions: number;
  forgetTurns(removed: { turns: { id: string; at: number; who: string; text: string }[]; exchanges: string[] }, home: string | undefined, ws?: WebSocket): Promise<void>;
  forecast(ws: WebSocket, always: boolean): Promise<Forecast | undefined>;
  placeForWindow(ws?: WebSocket): Promise<Place | undefined>;
  memoryFor(home: string | undefined): Memory;
  memoryNow(home: string | undefined, query?: string, limit?: number): Promise<{ facts: unknown[]; learning: boolean }>;
  forgetAll(memory: Memory, home: string | undefined, ws?: WebSocket): Promise<number>;
  forgetInChat(texts: string[], home: string | undefined, ws?: WebSocket): Promise<void>;
}

function forgetPersonalChats(host: WindowMemoryHost): void {
  if (!host.hasCore()) {
    if (host.homeCtx.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'core_objects'").toArray().length) {
      throw new Refusal("Saved chats aren’t available. Try again when Chat is back.");
    }
    return;
  }
  host.core().change((work) => {
    const { store } = work;
    const linked = new Set<string>();
    for (const { parent, about } of store.all("thread")) {
      if (parent) linked.add(parent);
      if (about?.kind === "thread") linked.add(about.id);
    }
    for (const issue of store.all("issue")) for (const link of issue.links) if (link.kind === "thread") linked.add(link.id);
    for (const plan of store.all("plan")) {
      if (plan.thread) linked.add(plan.thread);
      for (const piece of plan.pieces) if (piece.thread) linked.add(piece.thread);
    }
    for (const { targets } of store.all("instruction")) for (const target of targets) if (target.thread) linked.add(target.thread);
    for (const thread of store.all("thread", { agent: REMY_AGENT, project: "", issue: "", parent: "" })) {
      const { id } = thread;
      if (isCallThread(id) || linked.has(id) || thread.about || thread.source || thread.plan || thread.runner || thread.workspace
        || thread.pin || thread.subscription_only || work.files.sentTo(id).length) continue;
      const runs = store.all("run", { thread: id });
      if (!runs.length || runs.some((run) => run.agent !== REMY_AGENT || run.runner !== BRAIN_RUNNER || run.issue || run.parent || run.scheduled)) continue;
      if (thread.active) throw new Refusal("Wait for Remy to finish answering or stop the chat, then try again.");
      work.deleteThread(id);
    }
  });
}

async function handleMemoryWrite(
  host: WindowMemoryHost,
  ctx: WindowContext,
  message: Extract<MemoryWindowMessage, { type: "memory.remember" | "memory.update" }>,
): Promise<void> {
  const { send, home } = ctx;
  if (message.type === "memory.remember") {
    if (typeof message.id !== "string" || !message.id.trim()) return send({ type: "error", error: "Missing memory request ID." });
    if (Object.keys(message).some((key) => !["type", "id", "text"].includes(key))) return send({ type: "error", id: message.id, error: "Send only the selected text." });
  }
  const text = typeof message.text === "string" ? message.text.trim().replace(/\s+/g, " ") : "";
  if (!text || /[\0\u0085\ud800-\udfff]/u.test(text)) return send({ type: "error", id: message.id, error: "Say what it should remember." });
  if (SECRETS.test(text)) return send({ type: "error", id: message.id, error: "Remy doesn't remember passwords, codes or card numbers." });
  const memory = host.memoryFor(home);
  const id = message.type === "memory.update" ? String(message.fact ?? "") : "";
  const number = /^fact-(\d+)$/.exec(id)?.[1];
  const facts = number ? await memory.recall("", Number.MAX_SAFE_INTEGER) : [];
  const fact = facts.find((entry) => entry.id === Number(number));
  if (number && !fact) return send({ type: "error", id: message.id, error: "That memory has gone; refresh the page." });
  if (passportInput(text) || (fact && passportInput(fact.text))) {
    return send({ type: "error", id: message.id, error: "To save or change your passport country, say “Remember my passport country is [country].” Remy doesn't save passport numbers." });
  }
  if ((message.type === "memory.remember" || fact?.fromNote) && message.text.length > 500) {
    return send({ type: "error", id: message.id, error: "Choose up to 500 characters to remember." });
  }
  if (message.type === "memory.remember") {
    const excerpt = await host.facts.remember(text, "note", [], { fromNote: true });
    return send({ type: "memory", id: message.id, remembered: saved(excerpt).id, ...(await host.memoryNow(home)) });
  }
  if (fact) {
    const target = text.toLowerCase();
    if (facts.some((entry) => entry.id !== fact.id && entry.text.toLowerCase() === target)) {
      return send({ type: "error", id: message.id, error: "That fact is already saved. Choose different wording." });
    }
    await memory.remember(text, fact.kind, [fact.id]);
  } else {
    if (!(await memory.forgetLearned([id])).count) return send({ type: "error", id: message.id, error: "That memory has gone; refresh the page." });
    await memory.remember(text, "note");
  }
  return send({ type: "memory", id: message.id, ...(await host.memoryNow(home)) });
}

export async function handleMemoryWindow(host: WindowMemoryHost, ctx: WindowContext, message: MemoryWindowMessage): Promise<void> {
  const { ws, send, home } = ctx;
  switch (message.type) {
    case "history.get":
      return send({ type: "history", id: message.id, ...host.transcript.page(message) });
    case "history.delete": {
      const removed = host.transcript.remove({ turns: message.turns, conversation: message.conversation });
      await host.forgetTurns(removed, home);
      return send({ type: "history.deleted", id: message.id, turns: removed.turns.map((turn) => turn.id) });
    }
    case "weather.get": {
      const forecast = await host.forecast(ws, false);
      if (forecast) return send({ type: "weather", id: message.id, ...forecast });
      return send({ type: "error", id: message.id, error: (await host.placeForWindow(ws)) ? "The forecast isn't available right now." : "Remy doesn't know where you are yet." });
    }
    case "place.set": {
      const set = checkedPlace(message.place, "set");
      if (!set) return send({ type: "error", id: message.id, error: "That place is missing its city or coordinates." });
      await host.homeCtx.storage.put("placeSet", set);
      send({ type: "place", id: message.id, ...set });
      return host.homeCtx.waitUntil(host.forecast(ws, false));
    }
    case "quick.pin":
      host.quick.pin(String(message.text ?? ""), message.pinned === true);
      return send({ type: "quick", id: message.id, items: host.quick.items() });
    case "quick.remove":
      host.quick.remove(String(message.text ?? ""));
      return send({ type: "quick", id: message.id, items: host.quick.items() });
    case "memory.list":
      return send({ type: "memory", id: message.id, ...(await host.memoryNow(home, String(message.query ?? ""), Number(message.limit) || MEMORY_PAGE)) });
    case "memory.remember":
    case "memory.update":
      return handleMemoryWrite(host, ctx, message);
    case "memory.forget": {
      const memory = host.memoryFor(home);
      if (message.ids === "all") {
        try {
          forgetPersonalChats(host);
          const forgotten = await host.forgetAll(memory, home, ws);
          return send({ type: "memory", id: message.id, forgotten, ...(message.confirmChats === true ? { chatsForgotten: true } : {}), ...(memory === host.facts ? {} : { pending: true }), ...(await host.memoryNow(home)) });
        } catch (error) {
          if (error instanceof Refusal) throw error;
          throw new Refusal("I couldn’t confirm the whole deletion. Check your chats and memories, then try again.");
        }
      }
      const ids = Array.isArray(message.ids) ? message.ids.map(String).slice(0, 500) : [];
      const about = typeof message.about === "string" ? message.about.trim() : "";
      if (!ids.length === !about) return send({ type: "error", id: message.id, error: "Choose what to forget." });
      let count = 0;
      let texts: string[] = [];
      if (about) {
        texts = await memory.forgetAbout(about);
        count = texts.length;
        texts.push(about);
      } else {
        const gone = await memory.forget(ids.flatMap((id) => /^fact-(\d+)$/.exec(id)?.[1] ?? []).map(Number));
        const learned = await memory.forgetLearned(ids.filter((id) => !/^fact-\d+$/.test(id)));
        count = gone.length + learned.count;
        texts = [...gone.map((fact) => fact.text), ...learned.texts];
        if (learned.count > learned.texts.length) {
          host.deletions++;
          await host.homeCtx.storage.delete(["history", "historyAt"]);
        }
      }
      await host.forgetInChat(texts, home, ws);
      return send({ type: "memory", id: message.id, forgotten: count, ...(count && memory !== host.facts ? { pending: true } : {}), ...(await host.memoryNow(home)) });
    }
    case "memory.learning":
      await host.homeCtx.storage.put("learning", message.on === true);
      if (message.on !== true) for (const run of host.runs.values()) run.turn.learning = false;
      return send({ type: "memory", id: message.id, ...(await host.memoryNow(home)) });
    case "did.get":
      if (!attached(ws).did) ws.serializeAttachment({ ...attached(ws), did: true });
      return send({ type: "did", id: message.id, ...host.record.page(message) });
  }
}
