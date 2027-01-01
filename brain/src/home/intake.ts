import { type Aim, drops, type Heard, said, stopsOnce, takes, watches } from "../core/said.ts";
import type { CoreInbound, CoreOutbound } from "../core-contract.ts";
import { appVoiceRequest } from "../app-voice.ts";
import { passportNumberInput } from "../mail-research.ts";
import { copied } from "../core/old-bots.ts";
import { isRequestId } from "../requests.ts";
import { declines, stopsEverything } from "../runs.ts";
import { APP_ONLY, PASSPORT_WITHHELD, RECEIPT_FRAMES } from "./constants.ts";
import { attached, pauseDispatch } from "./helpers.ts";
import { handleInboundMessage } from "./ingress.ts";
import type { Hearing, Inbound, RemoteHold, RequestContext } from "./types.ts";
import type { AnswerHost } from "./answer-precheck.ts";
import type { MailServices } from "./mail-services.ts";

type IntakeHost = Parameters<typeof handleInboundMessage>[0] & Pick<AnswerHost,
  | "activeSends" | "hasPhone" | "pendingSend" | "reach" | "receiptDispatch" | "receiptDone" | "takeSeat"
  | "usesCore" | "waiting"
> & Pick<MailServices, "lines"> & {
  remoteHolds: Map<string, RemoteHold>;
  remoteLive(hold: RemoteHold): boolean;
  trackLocal(node?: string, run?: string, conn?: string): RequestContext["admission"];
  takeOldBots(): void;
};

export interface Intake {
  /** Each connection's receipt frames and pipelined requests, handled one at a time in the order they arrived. */
  readonly receiptOrder: Map<string, Promise<void>>;
  readonly errandOrder: WeakMap<WebSocket, Promise<void>>;
  /** Once everything he has said so far has reached its thread. */
  heard: Promise<void>;
  endDeviceControl(ws: WebSocket): void;
  botLive(ws: WebSocket): () => boolean;
  withdrawal(ws: WebSocket, text: string, ingress: RequestContext): RequestContext["withdrawal"];
}

export async function webSocketMessage(host: IntakeHost, input: Intake, ws: WebSocket, data: string | ArrayBuffer): Promise<void> {
  let message: Inbound;
  try { message = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data)); } catch { return; }
  const connection = attached(ws);
  if (connection.line && !["request", "confirm.answer", "stop"].includes(message.type)) return;
  if (message.type === "hello" && message.appOnly === true && !connection.appOnly) {
    ws.serializeAttachment({ ...connection, ...APP_ONLY });
    if (connection.conn) input.endDeviceControl(ws);
  }
  if (connection.appOnly) {
    if (message.type === "request" && message.via === "voice" && connection.appVoice) message = appVoiceRequest(message);
    else if (message.type === "request" && message.via !== "typed") {
      ws.send(JSON.stringify({ type: "reply", id: message.id, state: "error", text: "Use typed Chat in app-only mode.", actions: [], ms: 0, history: false }));
      return;
    }
    if (message.type === "confirm.answer" && message.source === "spoken") {
      ws.send(JSON.stringify({ type: "error", id: message.id, error: "tap_required" }));
      return;
    }
    if (message.type === "asking" || (message.type === "result" && !host.appTools(connection).length)) return;
    if (typeof message.type === "string" && message.type.startsWith("screen.")) {
      ws.send(JSON.stringify({ type: "error", ...("id" in message ? { id: message.id } : {}), error: "screens_off" }));
      return;
    }
  }
  const clarificationScope = message.type === "request" || message.type === "clarification.retire" ? host.clarificationScope(ws) : null;
  const { conn, node, requestReceipts, voiceConfirmations } = connection;
  // In the order they arrive, before anything waits: what he says goes where the window last said, not where it says next.
  const watch = message.type === "core.watch" && host.usesCore(ws) ? watches(message) : undefined;
  // After a drop his Mac and its page both say it again, and he may have begun a conversation there since.
  if (watch && (watch.aim === undefined || watch.aim !== aimOf(host, ws)?.aim)) talksTo(host, ws, watch);
  // What he said before "stop everything" and hasn't started yet doesn't start.
  if (message.type === "request" && typeof message.text === "string" && stopsEverything(message.text) && (message.via === "typed" || message.final === true)
      && node && !host.wiped && host.usesCore(ws) && stopsOnce(host.core(), node, String(message.id).slice(0, 80).toLowerCase())) {
    for (const heard of host.hearing.values()) if (heard.waits) host.unhear(heard);
  }
  const id = message.type === "calendar.update" ? message.event?.id : message.type === "feed.act" && message.action === "rsvp" && !(message.shown && message.answer === "yes") ? message.item : undefined;
  const account = typeof id === "string" ? /^googlecalendar:([0-9a-f]{64}):/.exec(id)?.[1] : undefined;
  if (account) host.calendar.presses.set(message, host.calendar.press(String(id), `cal:googlecalendar:${account}:events:`));
  let stopWatching: (() => void) | undefined;
  if (message.type === "calendar.update" || (message.type === "calendar.delete" && Array.isArray(message.seen))) {
    const calendar = String(message.event?.calendar ?? "");
    if (calendar.startsWith("outlook:")) {
      const scope = calendar.slice("outlook:".length);
      const event = String(message.event.id);
      const press = host.calendar.press(event, "cal:outlook:events:", scope, message.type === "calendar.update");
      host.calendar.presses.set(message, press);
      stopWatching = press.watchOutlook(event, scope);
    }
  }
  const ingress: RequestContext = {
    heard: message.type === "request" && message.via === "voice" && node && !host.wiped && typeof message.id === "string" && isRequestId(message.id) && typeof message.text === "string" && message.text.trim() && host.speaks(ws)
      ? hear(host, input, ws, message.id, message.text) : undefined,
    clarificationScope,
    prompt: clarificationScope ? host.clarifications.get(ws) : undefined,
    confirmation: message.type === "request" && host.waiting(ws) ? host.pendingConfirm?.id : undefined,
    admission: message.type === "request" && !requestReceipts ? host.trackLocal(node, message.id, conn)
      : (message.type === "calendar.update" && host.calendar.presses.has(message)) || message.type === "calendar.delete" || (message.type === "feed.act" && message.action === "rsvp") ? host.trackLocal(node, undefined, conn) : undefined,
  };
  if (stopWatching) {
    const local = ingress.admission, finish = stopWatching;
    ingress.admission = { live: () => local?.live() ?? true, left: () => local?.left() ?? false,
      finish: () => { finish(); local?.finish(); } };
  }
  ingress.halfHeard = message.type === "request" && message.via === "voice" && message.final !== true && (message.final === false || host.usesCore(ws))
    && typeof message.text === "string" && stopsEverything(message.text);
  if (message.type === "bots.change" || message.type === "bots.get") ingress.botLive = input.botLive(ws);
  if (message.type === "request" && !Object.hasOwn(message, "clarification")) {
    const negotiated = voiceConfirmations && message.via === "voice";
    if (Object.hasOwn(message, "voice_confirmation")) {
      ingress.voiceConfirmation = negotiated && message.final === true && typeof message.voice_confirmation === "string" ? message.voice_confirmation : "";
    } else if (negotiated) ingress.voiceConfirmation = null;
    if (!ingress.heard && typeof message.text === "string" && (message.via === "typed" || (message.via === "voice" && message.final === true))
        && (!ingress.prompt || !declines(message.text, [], false))) {
      ingress.withdrawal = input.withdrawal(ws, message.text, ingress);
    }
  } else if (message.type === "confirm.answer" && message.yes === false && node && !host.wiped && !(ws.readyState >= 2)
      && host.homeCtx.getWebSockets().includes(ws) && (message.source !== "spoken" || message.final === true)) {
    const remote = host.remoteHolds.get(message.id);
    if (remote?.requester === ws && remote.step.said === "send" && host.remoteLive(remote)) {
      ingress.withdrawal = { jobs: [], targets: [], remotes: [remote], release: pauseDispatch([remote]) };
    } else {
      const send = host.waiting(ws) && host.pendingConfirm?.id === message.id ? host.pendingSend(ws)
        : host.activeSends(node, ws).find((item) => item.id === message.id);
      if (send) ingress.withdrawal = { send, targets: [send], jobs: [], release: pauseDispatch([send]) };
    }
  }
  const handle = () => {
    const dispatch = () => handleInboundMessage(host, ws, message, ingress);
    if (message.type === "task.errand" || message.type === "task.errand.cancel") {
      const turn = (input.errandOrder.get(ws) ?? Promise.resolve()).then(dispatch);
      const tail = turn.catch(() => {});
      input.errandOrder.set(ws, tail);
      void tail.then(() => { if (input.errandOrder.get(ws) === tail) input.errandOrder.delete(ws); });
      return turn;
    }
    const handled = dispatch();
    return ingress.admission || ingress.withdrawal || ingress.heard ? handled.finally(() => {
      if (!ingress.started) {
        if (ingress.heard && ingress.heard.run === undefined) {
          const { key, turn, next } = ingress.heard;
          host.hearing.delete(key);
          void turn.then(next);
        }
        ingress.admission?.finish();
        ingress.withdrawal?.release?.();
      }
    }) : handled;
  };
  if (conn && requestReceipts && connection.registered === "ios" && message.type === "request.resume") await host.receiptsHandled(conn);
  if (!conn || !(RECEIPT_FRAMES.has(message.type) || (message.type === "request" && message.reserve === true))) return handle();
  const turn = (input.receiptOrder.get(conn) ?? Promise.resolve()).then(handle);
  const tail = turn.catch(() => {});
  input.receiptOrder.set(conn, tail);
  void tail.then(() => { if (input.receiptOrder.get(conn) === tail) input.receiptOrder.delete(conn); });
  return turn;
}

/** Whether what he just said is for a thread, settled as it arrives. Undefined when it is for Chat. */
function hear(host: IntakeHost, input: Intake, ws: WebSocket, id: string, text: string): Hearing | undefined {
  const { conn, node = "" } = attached(ws);
  const said = id.toLowerCase(), key = `${node}:${said}`;
  const known = host.hearing.get(key), { to, aim } = aimOf(host, ws) ?? {};
  const taken = known ? { thread: known.thread, first: false } : takes(host.core(), node, said, text, to, (thread) => [...host.hearing.values()].some((other) => other.waits && other.thread === thread), host.hasPhone(ws));
  if (!taken) return undefined;
  // What he says next goes there too, until the window says otherwise. Words sent again come right behind where he said them.
  if (taken.thread !== to && (taken.first || (aim !== undefined && typeof to !== "string"))) talksTo(host, ws, { to: taken.thread, aim });
  if (known) return Object.assign(known, { conn });
  const heard: Hearing = { key, said, thread: taken.thread, abort: new AbortController(), node, conn, waits: true, turn: input.heard, next: () => {} };
  input.heard = new Promise((resolve) => { heard.next = resolve; });
  host.hearing.set(key, heard);
  return heard;
}

/** Stops one spoken request: for good when its words haven't reached the thread, else the run that took them. */
export function unhear(host: IntakeHost, heard: Hearing): void {
  heard.abort.abort();
  if (heard.waits && !host.wiped) drops(host.core(), heard.node, heard.said);
}

function aimOf(host: IntakeHost, ws: WebSocket): Aim | undefined {
  const { node, talk } = attached(ws);
  return talk ?? host.homeCtx.storage.kv.get<Aim>(`talk:${node ?? ""}`);
}

/** Where an install's window says his words go, also for what he says before it is back after a reconnect. */
function talksTo(host: IntakeHost, ws: WebSocket, talk: Aim): void {
  const { node, appVoice } = attached(ws);
  ws.serializeAttachment({ ...attached(ws), talk });
  if (node && appVoice && !host.wiped) host.homeCtx.storage.kv.put(`talk:${node}`, talk);
}

/** Puts what he said into its conversation, one after another as he said them, and answers so it can be read to him. */
export async function hears(host: IntakeHost, aloud: Set<string>, ws: WebSocket, id: string, text: string, hearing: Hearing, start: Promise<unknown>, live: () => boolean): Promise<void> {
  const started = Date.now(), { said: key, node, abort } = hearing;
  let heard: Heard | undefined;
  try {
    await hearing.turn;
    await start;
    await host.takeSeat(ws);
    if (host.wiped) return;
    if (!live() || !host.receiptOpen(id) || !host.receiptDispatch(id)) host.unhear(hearing);
    hearing.waits = false;
    if (passportNumberInput(text)) drops(host.core(), node, key, PASSPORT_WITHHELD);
    const answer = said(host.core(), {
      id: key, text, node, aloud: aloud, stop: abort.signal, gone: () => host.wiped,
      shows: (thread) => {
        const to = host.reach(ws) ?? ws;
        to.serializeAttachment({ ...attached(to), coreLogs: [...(attached(to).coreLogs ?? []).filter((log) => log !== thread), thread].slice(-8) });
      },
    });
    hearing.next();
    heard = await answer;
  } catch (error) {
    console.error(JSON.stringify({ event: "said_failed", error: error instanceof Error ? error.name : "error" }));
    heard = { state: "error", text: "Remy hit an error on its side. Look in the conversation before you ask again." };
  } finally {
    hearing.waits = false;
    hearing.next();
  }
  if (!heard || host.wiped) return;
  host.receiptDone(id, abort.signal.aborted ? "stopped" : heard.state === "error" ? "error" : "done");
  const to = host.reach(ws);
  if (!to || to.readyState >= 2 || !host.speaks(to)) return;
  to.send(JSON.stringify({ type: "reply", id, text: heard.text, state: heard.state, ms: Date.now() - started, actions: [], ...(heard.state === "error" ? { history: false } : {}) }));
}

export async function coreMessage(host: IntakeHost, ws: WebSocket, message: CoreInbound): Promise<void> {
  const { core, node } = attached(ws);
  const refuse = (error: string) => ws.send(JSON.stringify({ type: "error", id: message.id, error, code: "refused" }));
  if (!core || !node || host.wiped || !host.coreOn) return refuse("Update Remy to use this.");
  if (!host.mayApprove(ws)) {
    console.warn(JSON.stringify({ event: "yes_refused", reason: "unkeyed", type: message.type }));
    return refuse("device_key_required");
  }
  if (message.type === "core.change" && message.command?.op === "request.answer" && !(await host.admitted(ws, true))) return refuse("Remy couldn't check this device. Try again in a moment.");
  if (host.wiped || ws.readyState >= 2) return;
  await host.takeSeat(ws);
  const started = Date.now();
  let reply: CoreOutbound;
  try {
    if (message.type === "core.get" && message.query?.op === "open" && !copied(host.core().store.sql)) host.takeOldBots();
    reply = message.type === "core.fetch" ? await host.core().fetch(message) : host.core().handle(message, node);
  } catch (error) {
    console.error(JSON.stringify({ event: "core_failed", type: message.type, error: error instanceof Error ? error.name : "error" }));
    reply = { type: "error", id: message.id, error: "Remy hit an error on its side, and nothing was changed. Try again.", code: "refused" };
  }
  if (message.type === "core.watch" && reply.type === "core") {
    ws.serializeAttachment({ ...attached(ws), coreLogs: message.logs });
    for (const line of host.lines.values()) line.look();
    host.core().runners.settle();
  }
  const ms = Date.now() - started;
  if (ms > 100) console.warn(JSON.stringify({ event: "core_slow", type: message.type, ms }));
  ws.send(JSON.stringify(reply));
  if (message.type === "core.watch" && reply.type === "core") for (const live of host.core().written(message.logs)) ws.send(JSON.stringify({ type: "core.live", ...live }));
  if (message.type === "core.get" && reply.type === "core" && (message.query.op === "open" || message.query.op === "sync")) {
    for (const live of host.core().agents!.doing()) ws.send(JSON.stringify({ type: "core.live", ...live }));
  }
}
