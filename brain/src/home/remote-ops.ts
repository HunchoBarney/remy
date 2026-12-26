import { pays, remoteSpoken, remoteYesHome, type RemoteFields, type RemoteStep } from "../remote-approval.ts";
import { KIND } from "../devices.ts";
import { type Notification, type Push, type Registration, remotePush } from "../push.ts";
import { ASKING_MS, CLOUD_TARGET, PUSH_RATES } from "./constants.ts";
import { attached, installStatus, pushKey, remoteYesSource, trySend } from "./helpers.ts";
import type { Attachment, ConfirmAnswer, RemoteHold } from "./types.ts";
import type { AnswerHost } from "./answer-precheck.ts";

interface RemoteHost extends Pick<AnswerHost,
  | "activity" | "admitted" | "clearConfirm" | "directory" | "homeCtx" | "homeEnv" | "pendingConfirm"
  | "remoteCurrent" | "remoteUsage" | "runs" | "wiped"
> {
  remoteHolds: Map<string, RemoteHold>;
  remoteLive(hold: RemoteHold): boolean;
  remoteActivity(step: RemoteStep & RemoteFields, run: string, where: string, now: number): void;
}

/**
 * Pushes to an iPhone install through APNs, only while none of its sockets is open: an open one shows it in the app.
 * The install must still be admitted by jarvis-keys and bound to this home; a token APNs calls dead, or one whose
 * install is revoked or unbound, is dropped. Nothing is pushed while either can't be asked.
 */
export async function notify(host: RemoteHost, push: Push, { home, node, install }: Partial<Attachment>, note: Notification): Promise<void> {
  if (!home || !node || !install || host.homeCtx.getWebSockets().some((ws) => attached(ws).node === node && !(ws.readyState >= 2))) return;
  const to = await host.homeCtx.storage.get<Registration>(pushKey(node));
  if (!to) return;
  if (!(await pushAllowed(host, node))) return void console.log(JSON.stringify({ event: "push_skipped", reason: "rate", kind: note.kind }));
  const status = await installStatus(host.homeEnv)(install).catch(() => 0);
  if (status === 401 || status === 403) return void await host.homeCtx.storage.delete(pushKey(node));
  if (status !== 200) return;
  const bound = await host.homeEnv.DIRECTORY.get(host.homeEnv.DIRECTORY.idFromName("directory")).home(node).catch(() => undefined);
  if (bound === undefined) return;
  if (bound !== home) return void await host.homeCtx.storage.delete(pushKey(node));
  if ((await push.send(to, node, note)) !== "gone") return;
  if ((await host.homeCtx.storage.get<Registration>(pushKey(node)))?.token === to.token) await host.homeCtx.storage.delete(pushKey(node));
}

/** Whether one more push fits the install's buckets (PUSH_RATES), kept in storage like the window's. */
async function pushAllowed(host: RemoteHost, node: string): Promise<boolean> {
  const now = Date.now();
  const key = `pushRate:${node}`;
  const before = (await host.homeCtx.storage.get<Partial<Record<keyof typeof PUSH_RATES, { tokens: number; at: number }>>>(key)) ?? {};
  const buckets = Object.fromEntries((Object.keys(PUSH_RATES) as (keyof typeof PUSH_RATES)[]).map((name) => {
    const { burst, ms } = PUSH_RATES[name];
    const bucket = before[name] ?? { tokens: burst, at: now };
    return [name, { tokens: Math.min(burst, bucket.tokens + ((now - bucket.at) / ms) * burst), at: now }];
  }));
  const allowed = Object.values(buckets).every((bucket) => bucket.tokens >= 1);
  if (allowed) for (const bucket of Object.values(buckets)) bucket.tokens--;
  await host.homeCtx.storage.put(key, buckets);
  return allowed;
}

export async function remoteAnswer(host: RemoteHost, ws: WebSocket, message: ConfirmAnswer, hold: RemoteHold): Promise<void> {
  if (ws !== hold.requester) {
    ws.send(JSON.stringify({ type: "confirm.cleared", id: message.id, outcome: "expired" }));
    return;
  }
  if (message.yes === false) return hold.finish("no");
  if (message.yes !== true || hold.busy || hold.step.expires <= Date.now()) return;
  if (!remoteYesSource(message, host.homeEnv.REMOTE_YES_SPOKEN) || (message.source === "spoken" && !remoteSpoken(hold.step))) {
    ws.send(JSON.stringify({ type: "error", id: message.id, error: "tap_required" }));
    return;
  }
  if (attached(ws).keyed !== true || message.action !== hold.step.action) return hold.finish("refused");
  hold.busy = true;
  const [requester, target] = await Promise.all([host.admitted(ws, true), host.admitted(hold.target, true)]);
  const verdict = requester && target && host.remoteLive(hold)
    ? await host.directory().verifyRemote(hold.step, message.signature).catch(() => "refused" as const) : "refused";
  while (hold.checks.size || hold.job.approval?.checks.size) {
    await Promise.all([...hold.checks, ...(hold.job.approval?.checks ?? [])]);
  }
  if (verdict !== "ok") return hold.finish(verdict);
  if (!host.remoteLive(hold)) return hold.finish("expired");
  const now = Date.now();
  if (!host.remoteUsage.record(hold.step.requester, pays(hold.step), now)) return hold.finish("approval_key_required");
  host.remoteActivity(hold.step, hold.run, "on your " + KIND[attached(hold.target).kind ?? "mac"].label, now);
  hold.finish("yes");
}

export function remoteActivity(host: RemoteHost, push: Push, step: RemoteStep & RemoteFields, run: string, where: string, now: number): void {
  console.log(JSON.stringify({ event: "remote_yes", requester: step.requester.slice(0, 12),
    target: step.target === CLOUD_TARGET ? "cloud" : step.target.slice(0, 12), action: step.action, home: step.home }));
  const item = { id: "remote:" + step.confirm, at: now, app: "remy", text: "A remote step was approved " + where + ".", undoable: false, stop: run };
  for (const other of host.homeCtx.getWebSockets()) {
    if (!attached(other).kind || other.readyState >= 2) continue;
    try { host.activity(other, item); } catch { continue; }
  }
  if (host.homeEnv.APNS_KEY && host.homeEnv.APNS_KEY_ID && host.homeEnv.APNS_TEAM_ID) {
    host.homeCtx.waitUntil(host.remoteUsage.pushOnce(step.requester, now, () => remoteDayPush(host, push, step.home, run, now)).catch(() => {}));
  }
}

export function cancelCloudConfirm(host: RemoteHost, outcome: "no" | "expired" = "no"): void {
  const pending = host.pendingConfirm;
  if (!pending?.cloud) return;
  host.clearConfirm();
  trySend(pending.cloud.requester, { type: "confirm.cleared", id: pending.id, outcome });
}

async function remoteDayPush(host: RemoteHost, push: Push, home: string, run: string, now: number): Promise<boolean> {
  for (const [key, to] of await host.homeCtx.storage.list<Registration>({ prefix: "push:" })) {
    const install = key.slice("push:".length);
    if (!(await host.directory().remotePushAllowed(home, install).catch(() => false))) continue;
    if (!(await pushAllowed(host, install))) continue;
    const outcome = await push.send(to, install, remotePush(run, now + ASKING_MS));
    if (outcome === "sent") return true;
    if (outcome === "gone" && (await host.homeCtx.storage.get<Registration>(key))?.token === to.token) await host.homeCtx.storage.delete(key);
  }
  return false;
}

export function remoteCurrent(host: RemoteHost, hold: RemoteHold, ws: WebSocket): boolean {
  const requester = attached(ws);
  return !host.wiped && ws === hold.requester && requester.keyed === true
    && requester.home === hold.step.home && requester.node === hold.step.requester
    && host.runs.get(hold.run) === hold.job && !hold.job.turn.abort.signal.aborted
    && host.homeCtx.getWebSockets().includes(ws) && !(ws.readyState >= 2);
}

export function remoteLive(host: RemoteHost, hold: RemoteHold): boolean {
  const target = attached(hold.target);
  return !target.appOnly && !attached(hold.requester).appOnly && remoteYesHome(host.homeEnv.REMOTE_YES_HOMES, hold.step.home) && host.remoteCurrent(hold, hold.requester)
    && target.home === hold.step.home && target.keyed === true
    && host.remoteHolds.get(hold.step.confirm) === hold && hold.step.expires > Date.now()
    && host.homeCtx.getWebSockets().includes(hold.target) && !(hold.target.readyState >= 2);
}
