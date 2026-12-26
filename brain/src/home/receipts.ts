import { cutOffReply } from "../open-chat.ts";
import { isReceiptRun, validReceiptID, type ReceiptView } from "../request-receipts.ts";
import { ALONE_MS, CONFIRM_TTL_MS, RATES, UNHEARD_REPLIES } from "./constants.ts";
import { attached, localMacReceiptHome, trySend } from "./helpers.ts";
import type {
  ClarificationPrompt, CloudHold, Hearing, ReceiptMessage, ReceiptWork, RecipientQuestion, RemoteHold,
} from "./types.ts";
import type { AnswerHost } from "./answer-precheck.ts";

interface ReceiptHost extends Pick<AnswerHost,
  | "admitted" | "cancelReceipt" | "clarifications" | "clarificationScope" | "cleanupLive" | "clearConfirm" | "directory"
  | "homeCtx" | "homeEnv" | "openChats" | "outlives" | "pendingConfirm" | "pendingNode" | "pendingRun" | "reach"
  | "receiptDone" | "receiptOpen" | "receiptSocket" | "receiptWork" | "requestReceipts" | "runs" | "savedCleanup"
  | "schedule" | "transcript" | "wakeQueued" | "wiped"
> {
  readonly hearing: Map<string, Hearing>;
  readonly lostCards: Set<string>;
  remoteHolds: Map<string, RemoteHold>;
  remoteWrites: Map<CloudHold, AbortController>;
  allow(kind: keyof typeof RATES): Promise<boolean>;
  dropCalls(run?: string): void;
  retireClarification(ws: WebSocket, prompt: ClarificationPrompt): void;
  receiptAdmission(ws: WebSocket): Promise<{ install: string; generation: number } | null>;
  receiptLive(run: string): boolean;
  missed(ws: WebSocket, node: string, id: string): string[] | undefined;
  saidReply(ws: WebSocket, node: string, request: string, id: string): Promise<string[] | undefined>;
  retell(ws: WebSocket, install: string, request: string, status: ReceiptView): Promise<boolean>;
  speaks(ws: WebSocket): boolean;
  unhear(heard: Hearing): void;
  stopSaid(ws: WebSocket, node: string, request: string): void;
}

export type Unheard = Map<string, { node: string; conn?: string; at: number; turns: string[]; asks: boolean; frames: string[] }>;

export function receiptSocket(host: ReceiptHost, ws: WebSocket, attachment = attached(ws)): { install: string; generation: number } | null {
  const { node, home, install, registered, keyed, registeredKey, receiptGeneration, requestReceipts } = attachment;
  return !host.wiped && host.homeEnv.REQUEST_RECEIPTS === "on" && requestReceipts && home && install && registered && keyed && registeredKey && node
    && ws.readyState < 2 && host.homeCtx.getWebSockets().includes(ws) && receiptGeneration !== undefined
    && host.requestReceipts.current(node, receiptGeneration) ? { install: node, generation: receiptGeneration } : null;
}

export function presentClarification(host: ReceiptHost, clarificationHandles: WeakMap<WebSocket, Set<string>>, ws: WebSocket, run: string, question: string, recipient?: RecipientQuestion): boolean {
  const scope = host.clarificationScope(ws);
  if (!scope || !host.receiptOpen(run)) return false;
  const used = clarificationHandles.get(ws) ?? new Set<string>();
  if (used.size >= 1000) return false;
  let address: string;
  do address = Array.from(crypto.getRandomValues(new Uint8Array(3)), (n) => String(n % 10)).join(""); while (used.has(address));
  used.add(address);
  clarificationHandles.set(ws, used);
  const prompt = { id: crypto.randomUUID(), revision: 1, scope, run, at: Date.now(), address, question, recipient };
  host.clarifications.set(ws, prompt);
  ws.send(JSON.stringify({ type: "clarification.prompt", id: prompt.id, revision: prompt.revision, run,
    kind: recipient ? "recipient" : "delete_target", text: question, address }));
  return true;
}

export async function receiptAdmission(host: ReceiptHost, ws: WebSocket, attachment?: ReturnType<typeof attached>): Promise<{ install: string; generation: number } | null> {
  const source = host.receiptSocket(ws, attachment);
  if (!source || !(await host.admitted(ws, true))) return null;
  const directory = host.directory();
  const scopedHome = localMacReceiptHome(host.homeEnv, source.install);
  const key = await (scopedHome ? directory.localMacReceiptKey(source.install, attached(ws).home ?? "") : directory.deviceKey(source.install)).catch(() => null);
  return key && key === attached(ws).registeredKey ? host.receiptSocket(ws, attachment && { ...attached(ws), requestReceipts: attachment.requestReceipts }) : null;
}

export function finishReceiptWork(host: ReceiptHost, toldRun: Map<string, string>, run: string, work: ReceiptWork): void {
  if (host.receiptWork.get(run) !== work) return;
  host.receiptWork.delete(run);
  toldRun.delete(run);
  const going = host.runs.get(run);
  if (going?.turn.abort !== work.abort) return;
  clearTimeout(going.alone);
  work.abort.abort();
  work.close?.();
  host.runs.delete(run);
  host.wakeQueued();
}

export function cancelReceipt(host: ReceiptHost, run: string): void {
  if (!isReceiptRun(run) || host.wiped) return;
  host.dropCalls(run);
  host.requestReceipts.stop(run);
  host.receiptWork.get(run)?.abort.abort();
  for (const ws of host.homeCtx.getWebSockets()) {
    const prompt = host.clarifications.get(ws);
    if (prompt?.run === run) host.retireClarification(ws, prompt);
  }
  const going = host.runs.get(run);
  if (going) {
    going.stopped = true;
    going.turn.abort.abort();
  }
  for (const hold of host.remoteHolds.values()) if (hold.run === run) hold.finish("no");
  for (const [write, abort] of host.remoteWrites) if (write.run === run) abort.abort();
  if (host.pendingRun?.id === run && host.pendingConfirm) {
    const { id, cloud } = host.pendingConfirm;
    const target = cloud?.requester ?? host.homeCtx.getWebSockets().find((ws) => attached(ws).node === host.pendingNode);
    host.clearConfirm();
    trySend(target, { type: "confirm.cleared", id, outcome: "no" });
  }
}

/** Sends a reply its install may not get, and keeps it with the turns it belongs to, so it goes when he deletes either. Only a connection that asked, or was told a receipt's run, surely knows that run, so any other is told again when it asks. */
export function replyKept(host: ReceiptHost, unheard: Unheard, toldRun: Map<string, string>, ws: WebSocket, id: string, reply: Record<string, unknown>, question?: string, answer?: { id: string }): void {
  const { node, conn } = attached(ws);
  const frame = JSON.stringify({ type: "reply", id, ...reply });
  if (node && question && answer && !host.wiped && host.outlives(ws)) {
    const now = Date.now();
    for (const [key, kept] of unheard) if (now - kept.at > ALONE_MS) unheard.delete(key);
    const theirs = [...unheard].filter(([, kept]) => kept.node === node);
    if (theirs.length >= UNHEARD_REPLIES) unheard.delete(theirs[0][0]);
    const reached = attached(host.reach(ws) ?? ws).conn;
    const heard = reached === conn || !isReceiptRun(id) || toldRun.get(id) === reached;
    unheard.set(`${node}:${id}`, { node, conn: heard ? reached : undefined, at: now,
      turns: [question, answer.id], asks: reply.state === "confirm", frames: [JSON.stringify({ type: "turn", turn: answer }), frame] });
  }
  ws.send(frame);
}

/** The frames of a reply this install may have missed, once per connection: none when he has deleted what was said since, or when it asks something no longer waiting. */
export function missed(host: ReceiptHost, unheard: Unheard, ws: WebSocket, node: string, id: string): string[] | undefined {
  const key = `${node}:${id}`, kept = unheard.get(key), { conn } = attached(ws);
  if (!kept || kept.conn === conn) return;
  if (Date.now() - kept.at > ALONE_MS || kept.turns.some((turn) => !host.transcript.get(turn))
    || (kept.asks && (host.pendingRun?.id !== id || !host.cleanupLive()))) {
    unheard.delete(key);
    return;
  }
  kept.conn = conn;
  return kept.frames;
}

/** Answers a receipt's status with the reply the install missed: the run as accepted, so the install knows whose reply it is, then the reply. False when there is none to give. */
export async function retell(host: ReceiptHost, ws: WebSocket, install: string, request: string, { run, state, outcome, stop_requested, result_acknowledged }: ReceiptView): Promise<boolean> {
  if (!run) return false;
  const frames = (!stop_requested && outcome !== "stopped" && (state !== "accepted" || host.pendingRun?.id === run) ? host.missed(ws, install, run) : undefined)
    ?? (!result_acknowledged ? await host.saidReply(ws, install, request, run) : undefined);
  if (!frames) return false;
  if (ws.readyState >= 2) return true;
  for (const frame of [JSON.stringify({ type: "request.receipt", request, run, state: "accepted" }), ...frames]) ws.send(frame);
  return true;
}

export async function receiptMessage(host: ReceiptHost, unheard: Unheard, toldRun: Map<string, string>, ws: WebSocket, message: ReceiptMessage): Promise<void> {
  if (!host.receiptSocket(ws) || !validReceiptID(message.request) || (message.type !== "request.stop" && !(await host.allow("window")))) return;
  const source = await host.receiptAdmission(ws);
  if (!source) return;
  const { install, generation } = source;
  const request = message.request.toLowerCase();
  if (message.type === "request.result_ack" && typeof message.run === "string") {
    const before = host.requestReceipts.status(install, generation, request, () => false);
    if (before.state === "completed" && before.run === message.run) host.requestReceipts.acknowledge(install, generation, request);
  }
  let telling = false;
  if (message.type === "request.stop") {
    const run = host.requestReceipts.stopRequest(install, generation, request);
    if (run) host.cancelReceipt(run);
    // His Mac takes the receipt as the last word on it, so what became of a spoken request goes first.
    const heard = run ? [...host.hearing.values()].find((heard) => heard.run === run) : undefined;
    if (heard && !heard.waits) {
      telling = true;
      ws.send(JSON.stringify({ type: "request.receipt", request, run, state: "accepted" }));
      await heard.told;
    } else {
      if (heard) host.unhear(heard);
      host.stopSaid(ws, install, request);
    }
  }
  const reserved = message.type === "request.reserve" ? host.requestReceipts.reserve(install, generation, request) : undefined;
  const status = reserved?.state === "reserved" ? reserved
    : host.requestReceipts.status(install, generation, request, (run) => host.receiptLive(run) && (host.speaks(ws) || ![...host.hearing.values()].some((heard) => heard.run === run)));
  if (message.type === "request.reserve" && status.state === "reserved") host.homeCtx.waitUntil(host.schedule());
  if (message.type === "request.result_ack" && status.run && message.run === status.run) unheard.delete(`${install}:${status.run}`);
  if (message.type === "request.status" && await host.retell(ws, install, request, status)) return;
  // The receipt of a Stop he said is done once it is handled, so pressing Stop on that leaves no mark there.
  if (message.type === "request.stop" && !telling && await host.retell(ws, install, request, { ...status, stop_requested: true })) return;
  const { conn } = attached(ws);
  if (message.type === "request.status" && status.state === "accepted" && status.run && conn) toldRun.set(status.run, conn);
  ws.send(JSON.stringify({ type: "request.receipt", ...(typeof message.id === "string" && message.id.length <= 80 ? { id: message.id } : {}), request, ...status }));
}

/** Says which requests were cut off, in the chat and to the install that asked: one still connected sees it now, and one that comes back finds it when it asks what became of them. */
export function tellCutOff(host: ReceiptHost, unheard: Unheard): void {
  const now = Date.now();
  for (const { run, node, turn, repeats, changed, state, at, card } of host.openChats.take(host.savedCleanup ? host.pendingRun?.id : undefined)) {
    const asked = host.transcript.get(turn);
    if (!asked || (state === "card" && now - at > CONFIRM_TTL_MS)) continue;
    const text = cutOffReply(asked.text, { state, changed });
    const answer = host.transcript.add({ who: "remy", text, ...(repeats && !changed ? { again: asked.id } : {}) });
    if (!changed) host.receiptDone(run, "error");
    const frames = [{ type: "turn", turn: answer }, { type: "reply", id: run, text, state: "error", ms: 0, actions: [] }].map((frame) => JSON.stringify(frame));
    const kept: { node: string; conn?: string; at: number; turns: string[]; asks: boolean; frames: string[] } = { node, at: now, turns: [asked.id, answer.id], asks: false, frames };
    unheard.set(`${node}:${run}`, kept);
    if (card) host.lostCards.add(card);
    for (const ws of host.homeCtx.getWebSockets()) if (attached(ws).node === node && !(ws.readyState >= 2)) {
      if (card) ws.send(JSON.stringify({ type: "confirm.cleared", id: card, outcome: "expired" }));
      ws.send(frames[0]);
      // A card's question already had its reply; anything else still shows as being worked on.
      if (card) continue;
      ws.send(frames[1]);
      if (!isReceiptRun(run)) kept.conn = attached(ws).conn;
    }
  }
}
