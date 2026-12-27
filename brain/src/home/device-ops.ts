import type { ActivityItem } from "../apps.ts";
import { remoteYesHome } from "../remote-approval.ts";
import { PC_JOIN_ID } from "../pc-joins.ts";
import { type Device, deviceOf, KIND, type Kind, prefixed } from "../devices.ts";
import { NODES_SEEN } from "./constants.ts";
import { attached, joinMessage, mine } from "./helpers.ts";
import type { HomeDevice, JoinOffer, Seen } from "./types.ts";
import type { AnswerHost } from "./answer-precheck.ts";

interface DeviceHost extends Pick<AnswerHost,
  | "admitted" | "directory" | "homeCtx" | "homeEnv" | "reach"
> {
  readonly prunedPushSockets: WeakSet<WebSocket>;
  dropped(ws: WebSocket): void;
  pcJoinKey(ws: WebSocket): string | undefined;
  pushToSocket(ws: WebSocket, frame: string): boolean;
  deviceList(home: string, gone?: WebSocket): Promise<HomeDevice[]>;
  pushDevices(gone?: WebSocket, except?: WebSocket): Promise<void>;
  pushDeviceActivity(item: ActivityItem, except?: WebSocket): void;
}

function trySend(ws: WebSocket, frame: string): boolean {
  try {
    ws.send(frame);
    return true;
  } catch {
    return false;
  }
}

/** Every install bound to this home, with the name and kind it last said, whether it's online, and when it last was. */
export async function deviceList(host: DeviceHost, home: string, gone?: WebSocket): Promise<HomeDevice[]> {
  const installs = await host.directory().homeInstalls(home);
  const seen = (await host.homeCtx.storage.get<Record<string, Seen>>(NODES_SEEN)) ?? {};
  const online = new Set(host.homeCtx.getWebSockets().filter((ws) => ws !== gone && !host.prunedPushSockets.has(ws) && !(ws.readyState >= 2))
    .map((ws) => attached(ws)).filter((it) => it.kind && it.node).map((it) => it.node));
  return installs.map(({ install, at, kind }) => {
    const known = seen[install];
    const said = known?.kind ?? (kind as Kind | null) ?? undefined;
    const up = online.has(install);
    return { id: install, ...(said ? { kind: said } : {}), name: known?.name ?? (said ? KIND[said].label : "New device"), ...(known?.nickname ? { nickname: known.nickname } : {}), ...(known?.computer ? { computer: known.computer } : {}), linked_at: at, online: up, ...(!up && known?.seen ? { seen_at: known.seen } : {}) };
  });
}

export function pushToSocket(host: DeviceHost, ws: WebSocket, frame: string): boolean {
  if (host.prunedPushSockets.has(ws)) return false;
  if (!(ws.readyState >= 2) && host.homeCtx.getWebSockets().includes(ws) && trySend(ws, frame)) return true;
  const closeCode = ws.readyState >= 2 ? null : 1011;
  console.warn(JSON.stringify({ event: "socket_push_pruned", close_code: closeCode }));
  host.homeCtx.waitUntil(socketDeparted(host, ws));
  if (closeCode !== null) {
    try { ws.close(closeCode, "push failed"); } catch { return false; }
  }
  return false;
}

/** Sends every device the home's list as it now stands; `gone` is a socket that is closing, `except` one answered already. */
export async function pushDevices(host: DeviceHost, gone?: WebSocket, except?: WebSocket): Promise<void> {
  const sockets = host.homeCtx.getWebSockets().filter((ws) => ws !== gone && !host.prunedPushSockets.has(ws) && attached(ws).kind);
  const home = sockets.map((ws) => attached(ws).home).find(Boolean);
  if (!home) return;
  const devices = await Promise.resolve().then(() => host.deviceList(home, gone)).catch(() => null);
  if (!devices) return;
  for (const ws of sockets) if (ws !== except) host.pushToSocket(ws, JSON.stringify({ type: "devices", devices: mine(devices, attached(ws).node) }));
}

/** A join waiting on device `ask.by`'s Allow (src/links.ts): every socket of that device is asked. One that is offline is asked when it connects. */
export async function joinAsk(host: DeviceHost, ask: JoinOffer, pcKey?: string): Promise<void> {
  for (const ws of host.homeCtx.getWebSockets()) {
    if (attached(ws).node !== ask.by || !attached(ws).kind) continue;
    if (PC_JOIN_ID.test(ask.link) && (!pcKey || host.pcJoinKey(ws) !== pcKey || attached(ws).home !== ask.home)) continue;
    host.pushToSocket(ws, JSON.stringify(joinMessage(ask)));
  }
}

/** A device came online: it's asked about any join still waiting on it, and every device hears the new list. */
export async function online(host: DeviceHost, ws: WebSocket, node: string): Promise<void> {
  const key = host.pcJoinKey(ws);
  const pcKey = key && await host.admitted(ws, true) ? key : undefined;
  const asks = await Promise.resolve().then(() => host.directory().linkAsks(node, pcKey)).catch(() => [] as JoinOffer[]);
  for (const ask of asks) {
    if (PC_JOIN_ID.test(ask.link) && (!pcKey || host.pcJoinKey(ws) !== pcKey || attached(ws).home !== ask.home)) continue;
    host.pushToSocket(ws, JSON.stringify(joinMessage(ask)));
  }
  await host.pushDevices();
}

export async function socketDeparted(host: DeviceHost, ws: WebSocket): Promise<void> {
  if (host.prunedPushSockets.has(ws)) return;
  host.prunedPushSockets.add(ws);
  try { host.dropped(ws); } catch { console.warn(JSON.stringify({ event: "socket_push_cleanup_failed" })); }
  const { node, kind } = attached(ws);
  if (!node || !kind) return;
  try {
    const seen = await host.homeCtx.storage.get<Record<string, Seen>>(NODES_SEEN);
    if (seen?.[node]) await host.homeCtx.storage.put(NODES_SEEN, { ...seen, [node]: { ...seen[node], seen: Date.now() } });
  } finally {
    host.homeCtx.waitUntil(host.pushDevices(ws));
  }
}

/** The open socket that hears what `ws` would: itself, else its install's newer one. */
export function reach(host: DeviceHost, ws: WebSocket): WebSocket | undefined {
  const { conn, node } = attached(ws);
  const open = host.homeCtx.getWebSockets().filter((socket) => !(socket.readyState >= 2));
  return open.find((socket) => conn !== undefined && attached(socket).conn === conn) ?? open.find((socket) => node !== undefined && attached(socket).node === node)
    ?? (ws.readyState >= 2 ? undefined : ws);
}

/**
 * What an outliving run sends goes to its own socket while that's open, then to the install's newer socket in this home
 * once the device has reconnected, and otherwise nowhere: an iPhone's answer is pushed, a Mac's waits in `unheard`.
 */
export function outliving(host: DeviceHost, ws: WebSocket): WebSocket {
  return new Proxy(ws, {
    get: (target, key) => {
      if (key === "send") return (message: string) => { try { host.reach(target)?.send(message); } catch { return; } };
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** bind-owner put an install in this home: it's recorded as seen, and the devices online hear that a device was added. */
export async function deviceAdded(host: DeviceHost, node: string, kind: Kind | null, name?: string): Promise<void> {
  const seen = await host.homeCtx.storage.get<Record<string, Seen>>(NODES_SEEN);
  if (seen?.[node]) return;
  await host.homeCtx.storage.put(NODES_SEEN, { ...seen, [node]: { name: name ?? (kind ? KIND[kind].label : "New device"), ...(kind ? { kind } : {}), at: Date.now() } });
  console.log(JSON.stringify({ event: "device_added", install: node.slice(0, 12), first: !seen }));
  if (!seen) return;
  const item: ActivityItem = { id: `joined:${node.slice(0, 12)}`, at: Date.now(), app: "remy", text: `A new ${kind ? KIND[kind].label : "device"} was added to your home.`, undoable: false };
  host.pushDeviceActivity(item);
}

export async function joined(host: DeviceHost, ws: WebSocket, node: string, { name, kind, computer }: NonNullable<ReturnType<typeof deviceOf>>): Promise<void> {
  const seen = await host.homeCtx.storage.get<Record<string, Seen>>(NODES_SEEN);
  const known = seen?.[node];
  if (known) {
    if (known.name !== name || known.kind !== kind || known.computer !== computer) await host.homeCtx.storage.put(NODES_SEEN, { ...seen, [node]: { ...known, name, kind, computer } });
    return;
  }
  await host.homeCtx.storage.put(NODES_SEEN, { ...seen, [node]: { name, kind, computer, at: Date.now() } });
  console.log(JSON.stringify({ event: "device_joined", install: node.slice(0, 12), first: !seen }));
  if (!seen) return;
  const item: ActivityItem = { id: `joined:${node.slice(0, 12)}`, at: Date.now(), app: "remy", text: `${name} joined your home.`, undoable: false };
  host.pushDeviceActivity(item, ws);
}

export function pushDeviceActivity(host: DeviceHost, item: ActivityItem, except?: WebSocket): void {
  const frame = JSON.stringify({ type: "activity", item });
  for (const other of host.homeCtx.getWebSockets()) if (other !== except && attached(other).kind) host.pushToSocket(other, frame);
}

/**
 * The devices online in this home in the order they connected, with their tool prefixes: every connection that said
 * hello. Another device is admitted afresh right before each call a request makes to it.
 */
export function devices(host: DeviceHost): Device[] {
  const online: (Omit<Device, "prefix" | "label"> & { at: number })[] = [];
  for (const ws of host.homeCtx.getWebSockets()) {
    const { conn, kind, name, at, remote, remoteRequester, keyed, home } = attached(ws);
    if (conn && kind) online.push({ conn, kind, name: name ?? KIND[kind].label, at: at ?? 0, remote: remote === true, keyed,
      remoteRequester: remoteRequester === true && keyed === true && remoteYesHome(host.homeEnv.REMOTE_YES_HOMES, home) });
  }
  return prefixed(online.sort((a, b) => a.at - b.at));
}
