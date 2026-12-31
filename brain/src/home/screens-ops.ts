import type { Turn } from "../agent.ts";
import type { ActivityItem } from "../apps.ts";
import { type Device, KIND, type Kind } from "../devices.ts";
import {
  ASK_MS, asksScreen, cleanSignal, credentialSeconds, DAILY_MINUTES, type Day, dayRefusal, iceServers, JOIN_MS,
  type Pairings, revokeTurn, screenEnds, type ScreenOps, type Session, SESSION_MS, SIGNALS_PER_SESSION, thisDay,
  type Size, VIEWERS_PER_SOURCE,
} from "../screens.ts";
import { untrusted } from "../untrusted.ts";
import { NODES_SEEN, SCREEN_DAY, SCREEN_PAIRS, SCREEN_TURN } from "./constants.ts";
import { attached, deviceId } from "./helpers.ts";
import type { Env } from "./env.ts";
import type { ScreenMessage, ScreenRecord } from "./types.ts";

const RESIZE_MS = 3_000;

interface ScreensHost {
  readonly homeCtx: DurableObjectState;
  readonly homeEnv: Env;
  readonly screenSessions: Map<string, Session>;
  readonly screenReleases: Map<string, Promise<boolean>>;
  readonly prunedPushSockets: WeakSet<WebSocket>;
  screenLosing: Promise<void>;
  screenSweeping: Promise<boolean>;
  screenReleasing(id: string, turn: string[], minutes?: number): void;
  screensMode(): string;
  socketOf(conn: string | undefined): WebSocket | undefined;
  admitted(ws: WebSocket, fresh?: boolean): Promise<boolean>;
  schedule(): Promise<void>;
  activity(ws: WebSocket, item: ActivityItem): void;
}

async function screenMinutesLeft(host: ScreensHost): Promise<{ day: Day; live: number; limit: number }> {
  const day = thisDay(await host.homeCtx.storage.get<Day>(SCREEN_DAY));
  const live = [...host.screenSessions.values()].reduce((sum, session) => sum + (Date.now() - session.started) / 60_000, 0);
  return { day, live, limit: Number(host.homeEnv.SCREENS_DAILY_MINUTES) || DAILY_MINUTES };
}

function screenFor(host: ScreensHost, conn: string | undefined, named: unknown): Session | string {
  if (typeof named === "string" && host.screenSessions.has(named)) return host.screenSessions.get(named)!;
  const all = [...host.screenSessions.values()];
  if (!all.length) return "Nothing is showing right now.";
  const mine = all.filter((session) => conn && (session.source.conn === conn || session.viewer.conn === conn || session.launcher === conn));
  const pool = mine.length ? mine : all;
  return pool.length === 1 ? pool[0] : "Two screens are showing: ask him which one.";
}

async function screenKeep(host: ScreensHost, session: Session): Promise<void> {
  const held = (await host.homeCtx.storage.get<Record<string, ScreenRecord>>(SCREEN_TURN)) ?? {};
  if (!host.screenSessions.has(session.id)) return;
  await host.homeCtx.storage.put(SCREEN_TURN, {
    ...held,
    [session.id]: { started: session.started, expires: session.expires, turn: session.turn } satisfies ScreenRecord,
  });
}

async function screenRelease(host: ScreensHost, id: string, turn: string[], minutes?: number): Promise<boolean> {
  if (minutes !== undefined) {
    const day = thisDay(await host.homeCtx.storage.get<Day>(SCREEN_DAY));
    await host.homeCtx.storage.put(SCREEN_DAY, { ...day, minutes: day.minutes + minutes } satisfies Day);
  }
  const failed: string[] = [];
  for (const user of turn) if (!(await revokeTurn(host.homeEnv, user))) failed.push(user);
  const held = (await host.homeCtx.storage.get<Record<string, ScreenRecord>>(SCREEN_TURN)) ?? {};
  const left = [...(held[id]?.ended ? held[id].turn.filter((user) => !turn.includes(user)) : []), ...failed];
  if (left.length) held[id] = { ...(held[id] ?? { started: Date.now(), expires: Date.now() }), turn: left, ended: true };
  else delete held[id];
  await host.homeCtx.storage.put(SCREEN_TURN, held);
  if (left.length) await host.schedule();
  return !left.length;
}

export function screenReleasing(host: ScreensHost, id: string, turn: string[], minutes?: number): void {
  const release = (host.screenReleases.get(id) ?? Promise.resolve(true)).then(() => screenRelease(host, id, turn, minutes));
  host.screenReleases.set(id, release);
  host.homeCtx.waitUntil(release.finally(() => { if (host.screenReleases.get(id) === release) host.screenReleases.delete(id); }));
}

export function endScreenSession(host: ScreensHost, session: Session, reason: string): void {
  if (!host.screenSessions.delete(session.id)) return;
  session.receiptJoin?.finish(false);
  session.receiptJoin = undefined;
  session.tvLayout?.finish?.();
  session.answer?.(false);
  for (const timer of session.timers) clearTimeout(timer);
  const minutes = (Date.now() - session.started) / 60_000;
  host.screenReleasing(session.id, session.turn, minutes);
  const frame = JSON.stringify({ type: "screen.ended", session: session.id, reason });
  for (const other of host.homeCtx.getWebSockets()) {
    if (host.prunedPushSockets.has(other) || other.readyState >= 2 || !attached(other).kind) continue;
    try { other.send(frame); } catch { continue; }
  }
  console.log(JSON.stringify({ event: "screen_ended", session: session.id.slice(0, 8), reason, minutes: Math.round(minutes * 10) / 10 }));
}

async function screenLostNow(host: ScreensHost): Promise<void> {
  const held = (await host.homeCtx.storage.get<Record<string, ScreenRecord>>(SCREEN_TURN)) ?? {};
  const lost = Object.keys(held).filter((session) => !held[session].ended && !host.screenSessions.has(session) && !host.screenReleases.has(session));
  if (!lost.length) return;
  const now = Date.now();
  const minutes = lost.reduce((sum, session) => sum + Math.max(0, Math.min(now, held[session].expires) - held[session].started) / 60_000, 0);
  const day = thisDay(await host.homeCtx.storage.get<Day>(SCREEN_DAY));
  await host.homeCtx.storage.put(SCREEN_DAY, { ...day, minutes: day.minutes + minutes } satisfies Day);
  const fresh = (await host.homeCtx.storage.get<Record<string, ScreenRecord>>(SCREEN_TURN)) ?? {};
  for (const session of lost) if (fresh[session] && !fresh[session].ended) fresh[session] = { ...fresh[session], ended: true };
  await host.homeCtx.storage.put(SCREEN_TURN, fresh);
  for (const session of lost) {
    for (const other of host.homeCtx.getWebSockets()) if (attached(other).kind) other.send(JSON.stringify({ type: "screen.ended", session, reason: "lost" }));
  }
  console.log(JSON.stringify({ event: "screen_lost", sessions: lost.length }));
}

export function runScreenLost(host: ScreensHost): Promise<void> {
  const next = host.screenLosing.then(() => screenLostNow(host));
  host.screenLosing = next.catch(() => {});
  return next;
}

export function runScreenSweep(host: ScreensHost): Promise<boolean> {
  const next = host.screenSweeping.then(async () => {
    await Promise.allSettled([...host.screenReleases.values()]);
    await runScreenLost(host);
    const held = (await host.homeCtx.storage.get<Record<string, ScreenRecord>>(SCREEN_TURN)) ?? {};
    const ended = Object.keys(held).filter((session) => held[session].ended && !host.screenReleases.has(session));
    if (!ended.length) return true;
    const results = await Promise.all(ended.map((session) => screenRelease(host, session, held[session].turn)));
    console.log(JSON.stringify({ event: "screen_swept", sessions: ended.length, left: results.filter((done) => !done).length }));
    return results.every(Boolean);
  });
  host.screenSweeping = next.catch(() => true);
  return next;
}

function screenAsk(host: ScreensHost, session: Session, requester: Device): Promise<boolean> {
  const source = host.socketOf(session.source.conn);
  if (!source || !host.screenSessions.has(session.id)) {
    endScreenSession(host, session, "disconnected");
    return Promise.resolve(false);
  }
  return new Promise((settle) => {
    const timer = setTimeout(() => session.answer?.(false), ASK_MS);
    session.timers.push(timer);
    session.answer = (yes) => {
      session.answer = undefined;
      clearTimeout(timer);
      if (!yes) endScreenSession(host, session, "declined");
      settle(yes && host.screenSessions.has(session.id));
    };
    source.send(JSON.stringify({
      type: "screen.ask", session: session.id, viewer: { id: deviceId(session.viewer.node), kind: session.viewer.kind, name: session.viewer.name },
      asked_on: { kind: requester.kind, name: requester.name }, expires: Date.now() + ASK_MS,
    }));
  });
}

async function screenBegin(host: ScreensHost, session: Session, canDispatch?: () => boolean): Promise<void> {
  const source = host.socketOf(session.source.conn);
  const viewer = host.socketOf(session.viewer.conn);
  if (!source || !viewer) return endScreenSession(host, session, "disconnected");
  if (!(await host.admitted(source, true)) || !(await host.admitted(viewer, true))) return endScreenSession(host, session, "signed_out");
  const { day, live, limit } = await screenMinutesLeft(host);
  if (!host.screenSessions.has(session.id)) return;
  const dispatch = canDispatch ?? session.receiptJoin?.dispatch;
  if (host.homeEnv.TURN_KEY_ID && host.homeEnv.TURN_KEY_API_TOKEN && dispatch?.() === false) return endScreenSession(host, session, "cancelled");
  const ttl = credentialSeconds(session.expires, limit - day.minutes - live);
  const [forSource, forViewer] = await Promise.all([iceServers(host.homeEnv, ttl), iceServers(host.homeEnv, ttl)]);
  for (const { username } of [forSource, forViewer]) if (username) session.turn.push(username);
  await screenKeep(host, session);
  if (!host.screenSessions.has(session.id)) return host.screenReleasing(session.id, session.turn);
  if (dispatch?.() === false) return endScreenSession(host, session, "cancelled");
  const peer = (party: Session["source"]) => ({ id: deviceId(party.node), kind: party.kind, name: party.name, key: party.key });
  try {
    source.send(JSON.stringify({ type: "screen.start", session: session.id, viewer: peer(session.viewer), ice_servers: forSource.servers, size: session.size, expires: session.expires }));
    viewer.send(JSON.stringify({ type: "screen.view", session: session.id, sender: peer(session.source), ice_servers: forViewer.servers, size: session.size, expires: session.expires }));
  } catch {
    return endScreenSession(host, session, "disconnected");
  }
  session.state = "live";
  session.receiptJoin?.finish(true);
  session.receiptJoin = undefined;
  const showing = { type: "screen.live", session: session.id, source: { kind: session.source.kind, name: session.source.name }, viewer: { kind: session.viewer.kind, name: session.viewer.name } };
  for (const other of host.homeCtx.getWebSockets()) if (attached(other).kind) other.send(JSON.stringify(showing));
}

async function startScreenShow(
  host: ScreensHost,
  ws: WebSocket,
  me: Device,
  text: string,
  turn: Turn,
  receiptRun: boolean,
  params: Parameters<ScreenOps["show"]>[0],
): Promise<string> {
  const directory = host.homeEnv.DIRECTORY.get(host.homeEnv.DIRECTORY.idFromName("directory"));
  const refused = (reason: string, said: string) => { console.log(JSON.stringify({ event: "screen_refused", reason })); return said; };
  if (!asksScreen(text)) return refused("not_asked", "He didn't ask to see a screen: don't start one.");
  await runScreenSweep(host);
  const ends = screenEnds(text, me.kind, { source: params.source, on: params.on });
  if ("error" in ends) return refused("ends", ends.error);
  const mine = attached(ws);
  if (!mine.node || mine.keyed !== true) return refused("requester_unkeyed", "This device hasn't proved its device key, so it can't start a screen.");
  const sockets = host.homeCtx.getWebSockets().filter((other) => attached(other).kind).sort((a, b) => (attached(a).at ?? 0) - (attached(b).at ?? 0));
  const of = (kind: Kind) => (kind === me.kind ? ws : sockets.find((other) => attached(other).kind === kind));
  const sourceWs = of(ends.source);
  const from = sourceWs && attached(sourceWs);
  if (!from?.node || !from.conn) return refused("source_offline", `His ${KIND[ends.source].label} isn't connected to Remy right now.`);
  if (!from.share?.send || from.keyed !== true) return refused("source_cannot_send", `His ${KIND[ends.source].label} can't share its screen with Remy yet.`);
  const viewerWs = of(ends.viewer);
  const to = viewerWs && attached(viewerWs);
  if (to && (!to.node || !to.share?.view || to.keyed !== true)) return refused("viewer_cannot_view", `His ${KIND[ends.viewer].label} can't show screens yet.`);
  if (!to && (ends.viewer !== "tv" || me.kind !== "mac" || !mine.tv)) return refused("viewer_offline", `His ${KIND[ends.viewer].label} isn't connected to Remy right now.`);
  const pairs = ((await host.homeCtx.storage.get<Pairings>(SCREEN_PAIRS)) ?? {})[from.node] ?? {};
  const paired = to?.node ? (pairs[to.node] ? [to.node] : []) : Object.keys(pairs).filter((node) => pairs[node].kind === ends.viewer);
  if (paired.length !== 1) {
    return refused("not_paired", paired.length ? `More than one ${KIND[ends.viewer].label} is paired: say which.`
      : `His ${KIND[ends.viewer].label} isn't paired with his ${KIND[ends.source].label}'s screen: he pairs it once on the ${KIND[ends.source].label}.`);
  }
  const viewerNode = paired[0];
  const [sourceKey, viewerKey] = await Promise.all([directory.deviceKey(from.node), directory.deviceKey(viewerNode)]);
  if (!sourceKey || !viewerKey || viewerKey !== pairs[viewerNode].key) {
    return refused("key_changed", `His ${KIND[ends.viewer].label}'s device key changed since it was paired: he pairs it again on the ${KIND[ends.source].label}.`);
  }
  const live = [...host.screenSessions.values()];
  if (live.some((session) => session.source.node === from.node && session.viewer.node === viewerNode)) return `It's already showing on his ${KIND[ends.viewer].label}.`;
  if (live.filter((session) => session.source.node === from.node).length >= VIEWERS_PER_SOURCE) return refused("viewers", "That screen is already showing on two devices: close one first.");
  const { day, live: running, limit } = await screenMinutesLeft(host);
  const over = dayRefusal(day, running, limit);
  if (over) return refused("daily_limit", over);
  await host.homeCtx.storage.put(SCREEN_DAY, { ...day, starts: day.starts + 1 } satisfies Day);
  const started = Date.now();
  const session: Session = {
    id: crypto.randomUUID(), size: params.size ?? "full", state: "asking", started, expires: started + SESSION_MS, signals: 0, turn: [], timers: [],
    source: { node: from.node, conn: from.conn, kind: ends.source, name: from.name ?? KIND[ends.source].label, key: sourceKey },
    viewer: { node: viewerNode, conn: to?.conn, kind: ends.viewer, name: pairs[viewerNode].name, key: viewerKey },
  };
  const still = ((await host.homeCtx.storage.get<Pairings>(SCREEN_PAIRS)) ?? {})[from.node]?.[viewerNode];
  if (still?.key !== viewerKey || still.at !== pairs[viewerNode].at) return refused("unpaired", `His ${KIND[ends.viewer].label} was unpaired from his ${KIND[ends.source].label}.`);
  if (turn.abort.signal.aborted || attached(ws).appOnly || (sourceWs && attached(sourceWs).appOnly) || (viewerWs && attached(viewerWs).appOnly)) return refused("cancelled", "He stopped the request.");
  host.screenSessions.set(session.id, session);
  const cancel = () => { if (session.state !== "live") endScreenSession(host, session, "cancelled"); };
  turn.abort.signal.addEventListener("abort", cancel, { once: true });
  try {
    await screenKeep(host, session);
    if (turn.abort.signal.aborted) return refused("cancelled", "He stopped the request.");
    session.timers.push(setTimeout(() => endScreenSession(host, session, "expired"), SESSION_MS));
    const where = `his ${KIND[ends.source].label}'s screen on his ${KIND[ends.viewer].label}`;
    if (!(await screenAsk(host, session, me))) return `He didn't say yes on his ${KIND[ends.source].label}, so ${where} isn't showing.`;
    session.state = "joining";
    console.log(JSON.stringify({ event: "screen_started", session: session.id.slice(0, 8), source: ends.source, viewer: ends.viewer }));
    if (to) {
      await screenBegin(host, session, turn.canDispatch);
      return host.screenSessions.has(session.id) ? `Showing ${where}.` : `Couldn't show ${where}.`;
    }
    session.launcher = mine.conn;
    const dispatch = receiptRun ? turn.canDispatch : undefined;
    const joined = dispatch && new Promise<boolean>((finish) => { session.receiptJoin = { dispatch, finish }; });
    session.timers.push(setTimeout(() => { if (session.state === "joining") endScreenSession(host, session, "viewer_missing"); }, JOIN_MS));
    const launched = await turn.call("tv_screen", { action: "launch", session: session.id }, "Opening Remy Screens on the TV");
    if (!launched.ok) {
      endScreenSession(host, session, "launch_failed");
      return `Couldn't open it on the TV: ${untrusted(turn.node.device, launched.error ?? "unknown error")}`;
    }
    if (joined) return await joined ? `Showing ${where}.` : `Couldn't show ${where}.`;
    return `Opening ${where}.`;
  } finally {
    turn.abort.signal.removeEventListener("abort", cancel);
    if (session.receiptJoin) endScreenSession(host, session, "cancelled");
  }
}

function layoutName(size: Size): string {
  return size === "small" ? "in a corner" : "full screen";
}

export function buildScreenOps(host: ScreensHost, ws: WebSocket, me: Device, text: string, turn: Turn, receiptRun: boolean): ScreenOps {
  const tvCall = async (session: Session, action: string) => {
    if (session.viewer.kind !== "tv" || !session.launcher || session.launcher !== attached(ws).conn || !attached(ws).tv) return;
    await turn.call("tv_screen", { action, session: session.id }, action === "close" ? "Putting the TV back" : action === "small" ? "Making it smaller on the TV" : "Making it full screen on the TV");
  };
  return {
    show: (params) => startScreenShow(host, ws, me, text, turn, receiptRun, params),
    layout: async ({ size, corner, session: named }) => {
      const session = screenFor(host, attached(ws).conn, named);
      if (typeof session === "string") return session;
      if (turn.canDispatch?.() === false) return "He stopped the request.";
      if (size && session.viewer.kind === "tv") {
        const viewer = host.socketOf(session.viewer.conn);
        const unknown = "I couldn't confirm the size on his TV.";
        if (turn.abort.signal.aborted) return "He stopped the request.";
        if (session.state !== "live" || !viewer || viewer.readyState >= 2) {
          session.appliedSize = undefined;
          session.tvLayout?.finish?.();
          return "The TV receiver isn't connected, so I couldn't resize it.";
        }
        session.tvLayout?.finish?.();
        session.appliedSize = undefined;
        const pending: NonNullable<Session["tvLayout"]> = { id: crypto.randomUUID() };
        let sent = false;
        const result = new Promise<Size | undefined>((resolve) => {
          const deadline = Date.now() + RESIZE_MS;
          const abort = () => finish();
          const timer = setTimeout(abort, RESIZE_MS);
          const finish = (applied?: Size) => {
            clearTimeout(timer);
            turn.abort.signal.removeEventListener("abort", abort);
            pending.finish = undefined;
            const confirmed = Date.now() < deadline ? applied : undefined;
            session.appliedSize = confirmed;
            resolve(confirmed);
          };
          pending.finish = finish;
          session.tvLayout = pending;
          turn.abort.signal.addEventListener("abort", abort, { once: true });
          try {
            viewer.send(JSON.stringify({ type: "screen.layout", session: session.id, size, layout_id: pending.id,
              ...(session.corner ? { corner: session.corner } : {}) }));
          } catch {
            finish();
            return;
          }
          session.size = size;
          sent = true;
        });
        const [current] = await Promise.all([result, sent ? tvCall(session, size).catch(() => {}) : undefined]);
        if (!current || session.tvLayout !== pending || !host.screenSessions.has(session.id)) return unknown;
        if (current !== size) return `His TV didn't change to that size. It reported ${layoutName(current)}.`;
        return current === "small" ? "Made it smaller on his TV." : "Made it full screen on his TV.";
      }
      if (size) session.size = size;
      if (corner) session.corner = corner;
      host.socketOf(session.viewer.conn)?.send(JSON.stringify({ type: "screen.layout", session: session.id, size: session.size, ...(session.corner ? { corner: session.corner } : {}) }));
      const on = KIND[session.viewer.kind].label;
      return size === "small" ? `Made it smaller on his ${on}.` : size === "full" ? `Made it full screen on his ${on}.` : `Asked his ${on} to move it to the ${corner!.replace("_", " ")}.`;
    },
    close: async ({ session: named }) => {
      const session = screenFor(host, attached(ws).conn, named);
      if (typeof session === "string") return session;
      if (turn.canDispatch?.() === false) return "He stopped the request.";
      endScreenSession(host, session, "closed");
      await tvCall(session, "close");
      return `Closed his ${KIND[session.source.kind].label}'s screen on his ${KIND[session.viewer.kind].label}.`;
    },
    status: () => {
      const all = [...host.screenSessions.values()];
      return all.length ? all.map((session) => {
        const layout = session.viewer.kind !== "tv" ? layoutName(session.size)
          : session.appliedSize ? `last confirmed ${layoutName(session.appliedSize)}` : "size unconfirmed";
        return `His ${KIND[session.source.kind].label} on his ${KIND[session.viewer.kind].label}, ${layout} (${session.id}).`;
      }).join(" ") : "Nothing is showing right now.";
    },
  };
}

export async function handleScreenMessage(host: ScreensHost, ws: WebSocket, message: ScreenMessage): Promise<void> {
  const send = (reply: Record<string, unknown>) => ws.send(JSON.stringify(reply));
  const me = attached(ws);
  const id = "id" in message ? message.id : undefined;
  if (host.screensMode() === "off") return send({ type: "error", ...(id ? { id } : {}), error: "screens_off" });
  await runScreenSweep(host);
  const directory = host.homeEnv.DIRECTORY.get(host.homeEnv.DIRECTORY.idFromName("directory"));
  const seen = (await host.homeCtx.storage.get<Record<string, { name: string; kind: Kind; at: number }>>(NODES_SEEN)) ?? {};
  const byId = (device: unknown) => {
    const found = typeof device === "string" && /^[0-9a-f]{16}$/.test(device) ? Object.keys(seen).filter((node) => node.startsWith(device)) : [];
    return found.length === 1 && found[0] !== me.node ? found[0] : undefined;
  };
  switch (message.type) {
    case "screen.devices.get": {
      if (!me.node || me.keyed !== true) return send({ type: "error", id, error: "device_key_required" });
      const pairs = ((await host.homeCtx.storage.get<Pairings>(SCREEN_PAIRS)) ?? {})[me.node] ?? {};
      const online = new Set(host.homeCtx.getWebSockets().map((other) => attached(other).node));
      const devices = await Promise.all(Object.entries(seen).filter(([node]) => node !== me.node).map(async ([node, device]) => ({
        id: deviceId(node), kind: device.kind, name: device.name, online: online.has(node), paired: Boolean(pairs[node]), key: await directory.deviceKey(node),
      })));
      return send({ type: "screen.devices", id, devices });
    }
    case "screen.pair": {
      const node = byId(message.device);
      if (!me.node || me.keyed !== true || !me.share?.send) return send({ type: "error", id, error: "cannot_send" });
      if (!node) return send({ type: "error", id, error: "unknown_device" });
      const key = await directory.deviceKey(node);
      if (!key) return send({ type: "error", id, error: "device_key_required" });
      const all = (await host.homeCtx.storage.get<Pairings>(SCREEN_PAIRS)) ?? {};
      const device = seen[node];
      await host.homeCtx.storage.put(SCREEN_PAIRS, { ...all, [me.node]: { ...all[me.node], [node]: { kind: device.kind, name: device.name, key, at: Date.now() } } } satisfies Pairings);
      console.log(JSON.stringify({ event: "screen_paired", source: me.kind, viewer: device.kind }));
      send({ type: "screen.paired", id, device: { id: deviceId(node), kind: device.kind, name: device.name, key } });
      const item: ActivityItem = { id: `screen-pair:${deviceId(node)}`, at: Date.now(), app: "remy", text: `${device.name} can now see your ${KIND[me.kind ?? "mac"].label}'s screen.`, undoable: false };
      for (const other of host.homeCtx.getWebSockets()) if (other !== ws && attached(other).kind) host.activity(other, item);
      return;
    }
    case "screen.unpair": {
      const node = byId(message.device);
      if (!me.node || me.keyed !== true) return send({ type: "error", id, error: "device_key_required" });
      if (!node) return send({ type: "error", id, error: "unknown_device" });
      const all = (await host.homeCtx.storage.get<Pairings>(SCREEN_PAIRS)) ?? {};
      const { [node]: _mine, ...keptMine } = all[me.node] ?? {};
      const { [me.node]: _theirs, ...keptTheirs } = all[node] ?? {};
      await host.homeCtx.storage.put(SCREEN_PAIRS, { ...all, [me.node]: keptMine, [node]: keptTheirs } satisfies Pairings);
      for (const session of [...host.screenSessions.values()]) {
        if ((session.source.node === me.node && session.viewer.node === node) || (session.source.node === node && session.viewer.node === me.node)) endScreenSession(host, session, "unpaired");
      }
      return send({ type: "screen.unpaired", id });
    }
    case "screen.answer": {
      const session = host.screenSessions.get(message.session);
      if (!session?.answer || !me.conn || session.source.conn !== me.conn || me.keyed !== true) { console.warn(JSON.stringify({ event: "screen_answer_refused" })); return; }
      return session.answer(message.yes === true);
    }
    case "screen.join": {
      const session = host.screenSessions.get(message.session);
      if (!session || session.state !== "joining" || !me.node || session.viewer.node !== me.node || me.keyed !== true || !me.share?.view) {
        console.warn(JSON.stringify({ event: "screen_join_refused" }));
        return send({ type: "screen.ended", session: message.session, reason: "refused" });
      }
      session.viewer.conn = me.conn;
      return screenBegin(host, session);
    }
    case "screen.signal": {
      const signal = cleanSignal(message as unknown as Record<string, unknown>);
      const session = signal && host.screenSessions.get(signal.session);
      const fromSource = session && me.conn !== undefined && session.source.conn === me.conn;
      const fromViewer = session && me.conn !== undefined && session.viewer.conn === me.conn;
      if (!signal || !session || session.state !== "live" || (!fromSource && !fromViewer)) { console.warn(JSON.stringify({ event: "screen_signal_refused", bad: !signal })); return; }
      if (++session.signals > SIGNALS_PER_SESSION) return endScreenSession(host, session, "too_many_signals");
      const peer = host.socketOf(fromSource ? session.viewer.conn : session.source.conn);
      if (!peer || !(await host.admitted(ws, true)) || !(await host.admitted(peer, true))) return endScreenSession(host, session, "signed_out");
      if (!host.screenSessions.has(session.id)) return;
      peer.send(JSON.stringify({ type: "screen.signal", ...signal, from: fromSource ? "source" : "viewer" }));
      return;
    }
    case "screen.state": {
      const session = host.screenSessions.get(message.session);
      if (!session || !me.conn || (session.source.conn !== me.conn && session.viewer.conn !== me.conn)) return;
      const reason = typeof message.reason === "string" && /^[a-z_]{1,32}$/.test(message.reason) ? message.reason : "ended";
      if (message.state === "ended") return endScreenSession(host, session, reason);
      if (session.state === "live" && session.viewer.kind === "tv" && session.viewer.conn === me.conn && me.keyed === true
          && (message.state === "small" || message.state === "full")) {
        const pending = session.tvLayout;
        if (pending?.finish) {
          if (message.layout_id === pending.id) pending.finish(message.state);
        } else if (message.layout_id === undefined) {
          session.appliedSize = message.state;
        }
      }
      console.log(JSON.stringify({ event: "screen_state", session: session.id.slice(0, 8), state: /^[a-z_]{1,16}$/.test(String(message.state)) ? message.state : "other" }));
      return;
    }
  }
}

export function handleScreenStop(host: ScreensHost, ws: WebSocket, message: ScreenMessage & { type: "screen.stop" }): void {
  const me = attached(ws);
  const member = (session: Session) => me.conn !== undefined && (session.source.conn === me.conn || session.viewer.conn === me.conn || session.launcher === me.conn);
  const sessions = typeof message.session === "string"
    ? [host.screenSessions.get(message.session)].filter((session): session is Session => session !== undefined && (member(session) || me.keyed === true))
    : [...host.screenSessions.values()].filter(member);
  for (const session of sessions) endScreenSession(host, session, "stopped");
  if (!sessions.length) host.homeCtx.waitUntil(runScreenLost(host).then(() => runScreenSweep(host)));
}
