import { OWNER, sha256 } from "../homes.ts";
import { phoneSetup } from "../phone/routes.ts";
import { checkedPlace } from "../location.ts";
import { isReceiptRun } from "../request-receipts.ts";
import { KIND } from "../devices.ts";
import { isCleanup } from "../cleanup.ts";
import { BILLING, HOME, KEYED, LINE, NODES_SEEN, PLACE, PROVEN, RECHECK_MS, REGISTERED_KEY } from "./constants.ts";
import { attached, installStatus, localMacReceiptHome, pushKey, toolsKey } from "./helpers.ts";
import { endScreenSession, runScreenLost, runScreenSweep } from "./screens-ops.ts";
import type { Attachment, CallEntry, CloudHold, Hearing, RemoteHold, Run, Seen } from "./types.ts";
import type { AnswerHost } from "./answer-precheck.ts";
import type { MailServices } from "./mail-services.ts";
import type { Unheard } from "./receipts.ts";

type AccessHost = Parameters<typeof endScreenSession>[0] & Pick<AnswerHost,
  | "bots" | "cancelReceipt" | "clarifications" | "clearConfirm" | "core" | "countAlone" | "directory" | "hasCore"
  | "hasSocket" | "outlives" | "pendingAction" | "pendingConfirm" | "pendingNode" | "pendingRun" | "receiptWork"
  | "requestReceipts" | "runs" | "wiped"
> & Pick<MailServices, "coreOn" | "resumes" | "revokedScanSockets"> & {
  readonly newest: Map<string, string>;
  readonly botSessions: WeakMap<WebSocket, object>;
  readonly localWork: Set<{ node: string; run?: string; conn?: string; left?: true }>;
  readonly hearing: Map<string, Hearing>;
  calls: Map<string, CallEntry>;
  remoteHolds: Map<string, RemoteHold>;
  remoteWrites: Map<CloudHold, AbortController>;
  endWork(node?: string): void;
  gitHubMacGone(node: string | undefined, home: string | undefined): void;
  invalidateGoogleScans(node?: string, conn?: string): Promise<void>;
  dropped(ws: WebSocket): void;
  retired(node: string): void;
  pushDevices(gone?: WebSocket, except?: WebSocket): Promise<void>;
  unhear(heard: Hearing): void;
  shut(ws: WebSocket, code: number, reason: string): void;
  cancelCloudConfirm(outcome?: "no" | "expired"): void;
};

/** Only the Worker reaches a home, after it has checked the connection. */
export async function fetch(host: AccessHost, phoneSocket: () => Promise<Response>, request: Request): Promise<Response> {
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response("WebSocket only\n", { status: 426 });
  if (request.headers.get(LINE) === "1") return phoneSocket();
  const install = request.headers.get(BILLING) ?? undefined;
  const node = install ? await sha256(install) : undefined;
  if (node && await host.homeCtx.storage.get(`retiredNode:${node}`)) return new Response("Install moved\n", { status: 403 });
  const home = request.headers.get(HOME);
  const scoped = node !== undefined && localMacReceiptHome(host.homeEnv, node) !== undefined;
  if (scoped) {
    const key = home ? await host.directory().localMacReceiptKey(node, home).catch(() => null) : null;
    if (!key || request.headers.get(KEYED) !== "1" || request.headers.get(REGISTERED_KEY) !== key) {
      return new Response("device_proof_invalid", { status: 401 });
    }
  }
  for (const old of host.homeCtx.getWebSockets()) {
    if (attached(old).node !== node) continue;
    host.dropped(old);
    old.close(4000, "replaced by a new connection");
  }
  const receiptGeneration = node && host.homeEnv.REQUEST_RECEIPTS === "on" ? host.requestReceipts.open(node) : undefined;
  const { 0: client, 1: server } = new WebSocketPair();
  host.homeCtx.acceptWebSocket(server);
  const place = request.headers.get(PLACE);
  const ipPlace = place ? checkedPlace(JSON.parse(decodeURIComponent(place)), "ip") : undefined;
  const conn = crypto.randomUUID();
  if (node) host.newest.set(node, conn);
  server.serializeAttachment({ install, home: request.headers.get(HOME) ?? undefined, checked: Date.now(), node, conn, at: Date.now(), receiptGeneration, keyed: request.headers.get(KEYED) === "1", registeredKey: request.headers.get(REGISTERED_KEY) ?? undefined, proven: request.headers.get(PROVEN) ?? undefined, ...(scoped ? { receiptsRequired: true } : {}), ...(ipPlace ? { ipPlace } : {}) } satisfies Partial<Attachment>);
  if (home) await host.homeCtx.storage.put("homeName", home);
  if (home === OWNER) await host.homeCtx.storage.delete("nodeTokenHash");
  if (await host.homeCtx.storage.get("placeMac")) await host.homeCtx.storage.delete("placeMac");
  return new Response(null, { status: 101, webSocket: client });
}

/**
 * Its account was revoked: close its nodes, which then reconnect to the sign-in step. Screens end first, persisted ones
 * included, so devices hear it, and every socket closes before any TURN credential is revoked. False when one couldn't
 * be revoked yet, which the alarm retries.
 */
export async function signOut(host: AccessHost): Promise<boolean> {
  host.bots.stopNode();
  host.endWork();
  if (host.hasCore()) host.core().change((work) => work.stopRuns(work.activeRuns().map(({ id }) => id)));
  for (const ws of host.homeCtx.getWebSockets()) host.revokedScanSockets.add(ws);
  await host.invalidateGoogleScans();
  for (const session of [...host.screenSessions.values()]) endScreenSession(host, session, "signed_out");
  await runScreenLost(host);
  for (const ws of host.homeCtx.getWebSockets()) await signedOut(host, ws);
  host.endWork();
  return runScreenSweep(host);
}

/**
 * One of the home's installs signed itself out (POST /v1/account/sign-out): it's retired at this home's door first, so an
 * upgrade the Worker already let through is refused, then its sockets close with 4003, its runs stop, and its push
 * token, tools and last-seen entry go, as when another device removes it.
 */
export async function installSignedOut(host: AccessHost, node: string): Promise<void> {
  host.bots.stopNode(node);
  host.endWork(node);
  for (const ws of host.homeCtx.getWebSockets()) if (attached(ws).node === node) host.revokedScanSockets.add(ws);
  await host.homeCtx.storage.put(`retiredNode:${node}`, true);
  host.gitHubMacGone(node, await host.homeCtx.storage.get<string>("homeName"));
  await host.invalidateGoogleScans(node);
  for (const ws of host.homeCtx.getWebSockets()) {
    if (attached(ws).node !== node) continue;
    host.dropped(ws);
    await signedOut(host, ws);
  }
  host.endWork(node);
  host.retired(node);
  const { [node]: _gone, ...kept } = (await host.homeCtx.storage.get<Record<string, Seen>>(NODES_SEEN)) ?? {};
  await host.homeCtx.storage.put(NODES_SEEN, kept);
  await host.homeCtx.storage.delete([toolsKey(node), pushKey(node)]);
  await host.pushDevices();
  await runScreenSweep(host);
}

/** Ends everything an install asked for (every install's when it's unset), even from a socket already gone: its approved steps not yet sent, its requests not yet started and its runs. */
export function endWork(host: AccessHost, unheard: Unheard, node?: string): void {
  const theirs = (owner?: string) => node === undefined || owner === node;
  for (const run of host.runs.values()) if (theirs(run.node)) leave(run);
  for (const [run, work] of host.receiptWork) if (theirs(work.node)) {
    host.cancelReceipt(run);
    work.abort.abort();
  }
  for (const work of host.localWork) if (theirs(work.node)) {
    work.left = true;
    host.localWork.delete(work);
  }
  for (const heard of host.hearing.values()) if (heard.waits && theirs(heard.node)) host.unhear(heard);
  for (const [key, kept] of unheard) if (theirs(kept.node)) unheard.delete(key);
}

/** Signs one connection out (4003): its install's push token goes, every run its install asked for stops (an iPhone's from a socket already gone too), and its screens end. */
async function signedOut(host: AccessHost, ws: WebSocket): Promise<void> {
  const { conn, node, receiptGeneration } = attached(ws);
  if (node) host.bots.stopNode(node, conn);
  host.gitHubMacGone(node, attached(ws).home);
  host.revokedScanSockets.add(ws);
  if (node) await host.invalidateGoogleScans(node, conn);
  for (const [key, resume] of host.resumes) if (resume.conn === conn) host.resumes.delete(key);
  if (node && node === host.pendingNode && (isCleanup(host.pendingAction) || (host.pendingRun && isReceiptRun(host.pendingRun.id)))) host.clearConfirm();
  if (node) host.endWork(node);
  if (node && receiptGeneration !== undefined && !host.wiped) host.requestReceipts.close(node, receiptGeneration);
  for (const run of host.runs.values()) if (run.from === conn) leave(run);
  if (node) await host.homeCtx.storage.delete(pushKey(node));
  for (const session of [...host.screenSessions.values()]) if (conn && (session.source.conn === conn || session.viewer.conn === conn)) endScreenSession(host, session, "signed_out");
  ws.close(4003, "signed out");
}

/**
 * Closes sockets after a key reset or re-link; a re-link also refuses upgrades the Worker already authorized. The
 * install's screens end and its sockets close at once, so none stays marked as keyed without a key. Revoking TURN
 * credentials comes after, so a slow TURN provider never holds the old socket open.
 */
export async function reverify(host: AccessHost, node: string, retired = false): Promise<void> {
  host.bots.stopNode(node);
  host.endWork(node);
  for (const ws of host.homeCtx.getWebSockets()) if (attached(ws).node === node) host.revokedScanSockets.add(ws);
  if (retired) await host.homeCtx.storage.put(`retiredNode:${node}`, true);
  host.gitHubMacGone(node, await host.homeCtx.storage.get<string>("homeName"));
  await host.invalidateGoogleScans(node);
  if (node === host.pendingNode && (isCleanup(host.pendingAction) || (host.pendingRun && isReceiptRun(host.pendingRun.id)))) host.clearConfirm();
  for (const session of [...host.screenSessions.values()]) if (session.source.node === node || session.viewer.node === node) endScreenSession(host, session, "reverified");
  for (const ws of host.homeCtx.getWebSockets()) {
    if (attached(ws).node !== node) continue;
    host.dropped(ws);
    host.shut(ws, 4401, "re-verify");
  }
  await runScreenSweep(host);
}

/**
 * Whether jarvis-keys still admits this connection's install and the Directory still binds it to this home, asked
 * again once it was last asked RECHECK_MS ago, so an install revoked there or unbound here loses its cloud apps too. A refused one is closed and goes back to the sign-in step;
 * an unreachable jarvis-keys keeps it. Every connection the Worker routes carries its install.
 */
/** `fresh`: for a call from another device's request, asked now and refused when it can't be asked. */
export async function admitted(host: AccessHost, ws: WebSocket, fresh = false): Promise<boolean> {
  const attachment = (ws.deserializeAttachment() ?? {}) as Partial<Attachment>;
  if (attachment.line) return phoneSetup(host.homeEnv) !== undefined;
  if (!attachment.install) return true;
  if (attachment.checked === undefined && !fresh) {
    ws.serializeAttachment({ ...attachment, checked: Date.now() });
    return true;
  }
  if (!fresh && Date.now() - attachment.checked! < RECHECK_MS) return true;
  let status: number;
  let bound: string | null = null;
  try {
    status = await installStatus(host.homeEnv)(attachment.install);
    if (status === 200) bound = await host.homeEnv.DIRECTORY.get(host.homeEnv.DIRECTORY.idFromName("directory")).home(await sha256(attachment.install));
  } catch {
    return !fresh;
  }
  if (fresh && status !== 200) {
    if (status === 401 || status === 403) await signedOut(host, ws);
    return false;
  }
  if (status === 401 || status === 403 || (status === 200 && bound !== attachment.home)) {
    await signedOut(host, ws);
    return false;
  }
  if (status === 200) ws.serializeAttachment({ ...(ws.deserializeAttachment() as Partial<Attachment>), checked: Date.now() });
  return true;
}

export function endDeviceControl(host: AccessHost, ws: WebSocket): void {
  const { conn, kind } = attached(ws);
  for (const hold of host.remoteHolds.values()) if (hold.requester === ws || hold.target === ws) hold.finish("expired");
  for (const [id, call] of host.calls) {
    if (call.conn !== conn) continue;
    host.calls.delete(id);
    call.resolve(call.lost(`The ${KIND[kind ?? "mac"].label} disconnected.`));
  }
  for (const session of [...host.screenSessions.values()]) if (conn && (session.source.conn === conn || session.viewer.conn === conn)) endScreenSession(host, session, "disconnected");
}

/** A node left, or a new connection of its install replaced it: its calls fail, and the runs it asked for stop, except those that outlive it, and its bots, which finish or keep waiting for approval. Runs it only acted for go on. */
export function dropped(host: AccessHost, droppedSockets: WeakSet<WebSocket>, runnerSocket: (runner: string) => WebSocket | undefined, ws: WebSocket): void {
  host.botSessions.delete(ws);
  host.clarifications.delete(ws);
  const { conn, node, receiptGeneration, runner } = attached(ws);
  const outlives = host.outlives(ws);
  if (!outlives) for (const run of host.runs.values()) if (run.from === conn) leave(run);
  if (conn && !host.wiped) host.bots.release((gone) => gone === conn);
  for (const [key, resume] of host.resumes) if (resume.conn === conn) host.resumes.delete(key);
  if (node && receiptGeneration !== undefined && !host.wiped) host.requestReceipts.close(node, receiptGeneration);
  if (conn && !outlives) {
    for (const [run, work] of host.receiptWork) if (work.conn === conn && host.pendingRun?.id !== run) host.cancelReceipt(run);
  }
  if (host.pendingConfirm?.cloud?.requester === ws) host.cancelCloudConfirm("expired");
  for (const [write, stop] of host.remoteWrites) if (write.requester === ws) stop.abort();
  endDeviceControl(host, ws);
  for (const run of host.runs.values()) if (run.outlives && run.node === node) host.countAlone(run);
  droppedSockets.add(ws);
  if (runner && !host.wiped && host.coreOn && !runnerSocket(runner)) host.core().runners.gone(runner);
}

/** Stops what outlives its socket once the install has had none open for the cap: all of it, so none takes the place another leaves. */
export function countAlone(host: AccessHost, alone: number, run: Run): void {
  clearTimeout(run.alone);
  run.alone = setTimeout(() => {
    if (host.hasSocket(run.node)) return;
    for (const other of host.runs.values()) if (other.outlives && other.node === run.node) leave(other);
  }, alone);
}

/** Ends a run because its device is gone, not because he stopped it, so its answer never says he did. */
function leave(run: Run): void {
  if (!run.stopped && !run.turn.abort.signal.aborted) run.left = true;
  run.turn.abort.abort();
}
