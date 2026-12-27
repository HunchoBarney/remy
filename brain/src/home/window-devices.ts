import { retryWindow } from "../account-state.ts";
import type { ActivityItem } from "../apps.ts";
import type { Bots } from "../bots.ts";
import type { Core } from "../core/core.ts";
import type { Kind } from "../devices.ts";
import { PC_JOIN_ID } from "../pc-joins.ts";
import { GATED } from "../runner-gate.ts";
import { NODES_SEEN } from "./constants.ts";
import type { Directory } from "./directory.ts";
import { attached, mine, pcSetup, pushKey, toolsKey } from "./helpers.ts";
import type { Env } from "./env.ts";
import type { HomeDevice, Seen } from "./types.ts";
import type { WindowContext, WindowInputMessage } from "./window-shared.ts";

type DevicesWindowMessage = Extract<
  WindowInputMessage,
  { type: "devices.list" | "devices.link" | "devices.join.answer" | "runners.invite" | "runners.remove" | "device.remove" | "device.nickname" }
>;

interface WindowDevicesHost {
  readonly homeCtx: DurableObjectState;
  readonly homeEnv: Env;
  readonly bots: Bots;
  readonly revokedScanSockets: WeakSet<WebSocket>;
  readonly runnerGate: ReturnType<NonNullable<Env["RUNNER_GATE"]>["get"]> | undefined;
  directory(): DurableObjectStub<Directory>;
  deviceList(home: string, gone?: WebSocket): Promise<HomeDevice[]>;
  pcJoinKey(ws: WebSocket): string | undefined;
  admitted(ws: WebSocket, fresh?: boolean): Promise<boolean>;
  pushToSocket(ws: WebSocket, frame: string): boolean;
  deviceAdded(install: string, kind: Kind | null, name?: string): Promise<void>;
  pushDeviceActivity(item: ActivityItem, except?: WebSocket): void;
  pushDevices(gone?: WebSocket, except?: WebSocket): Promise<void>;
  runnerLeft(runner: string): void;
  usesCore(ws: WebSocket): boolean;
  core(): Core;
  gitHubMacGone(node: string | undefined, home: string | undefined): void;
  endWork(node?: string): void;
  dropped(ws: WebSocket): void;
  invalidateGoogleScans(node?: string, conn?: string): Promise<void>;
  retired(node: string): void;
}

async function nicknameComputer(host: WindowDevicesHost, { ws, send, home, node }: WindowContext, message: Extract<DevicesWindowMessage, { type: "device.nickname" }>) {
  const { id, target, device, nickname, was } = message;
  const refuse = (error: string) => send({ type: "error", id, error });
  if (!home || !node || !host.usesCore(ws) || typeof device !== "string") return refuse("That computer isn't available.");
  if (nickname !== null && (typeof nickname !== "string" || !nickname.trim() || nickname.length > 48 || /[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u.test(nickname))) {
    return refuse("Use one line, up to 48 characters.");
  }
  const value = nickname?.trim();
  const changed = "The nickname changed on another device. Close this and try again.";
  if (target === "runner" && host.runnerGate && device.startsWith(GATED)) {
    const core = host.core();
    const runner = core.store.get("runner", device);
    if (!runner || runner.kind === "brain") return refuse("That computer isn't available.");
    if ((runner.nickname ?? null) !== was) return refuse(changed);
    core.change(() => core.store.set("runner", runner, { nickname: value }));
  } else if (target === "device" && (await host.deviceList(home)).some((d) => d.id === device && (d.kind === "mac" || d.kind === "windows"))) {
    const seen = await host.homeCtx.storage.get<Record<string, Seen>>(NODES_SEEN);
    const known = seen?.[device];
    if (!seen || !known) return refuse("That computer isn't available.");
    if ((known.nickname ?? null) !== was) return refuse(changed);
    if (value) known.nickname = value;
    else delete known.nickname;
    await host.homeCtx.storage.put(NODES_SEEN, seen);
    await host.pushDevices();
  } else return refuse("That computer isn't available.");
  return send({ type: "ok", id });
}

export async function handleDevicesWindow(host: WindowDevicesHost, ctx: WindowContext, message: DevicesWindowMessage): Promise<void> {
  const { ws, send, home, node } = ctx;
  switch (message.type) {
    case "devices.list": {
      const devices = home ? await host.deviceList(home).catch(() => null) : [];
      return devices ? send({ type: "devices", id: message.id, devices: mine(devices, node) }) : send({ type: "error", id: message.id, error: "unavailable" });
    }
    case "devices.link": {
      if (message.pc_sign_in === true) {
        const key = host.pcJoinKey(ws);
        if (!node || !key || !home || !(await host.admitted(ws, true))) return send({ type: "devices.link", id: message.id, error: "not_allowed" });
        const minted = await host.directory().pcJoinMint(node, key, home).catch(() => ({ error: "unavailable" }));
        return send({ type: "devices.link", id: message.id, pc_sign_in: true, ...minted });
      }
      const minted = node && host.homeEnv.BRAIN_URL ? await host.directory().linkMint(node).catch(() => ({ error: "unavailable" as const })) : { error: "unavailable" as const };
      if ("error" in minted) {
        return send({ type: "devices.link", id: message.id, error: minted.error,
          ...("reset_at" in minted && minted.reset_at !== undefined ? retryWindow(minted.reset_at) : {}) });
      }
      return send({ type: "devices.link", id: message.id, code: minted.code, url: `${host.homeEnv.BRAIN_URL}/link/${minted.code}`, app_url: `remy://link?code=${minted.code}`, expires_at: minted.expires });
    }
    case "devices.join.answer": {
      if (!node || typeof message.join !== "string" || typeof message.fingerprint !== "string" || typeof message.allow !== "boolean") {
        return send({ type: "error", id: message.id, error: "invalid" });
      }
      if (PC_JOIN_ID.test(message.join)) {
        const key = host.pcJoinKey(ws);
        if (!key || !home || message.source !== "tap" || message.endorse !== undefined || !(await host.admitted(ws, true))) {
          return send({ type: "error", id: message.id, error: "not_allowed" });
        }
        const decided = await host.directory().pcJoinDecide(message.join, node, key, home, message.fingerprint, message.allow).catch(() => undefined);
        if (decided === undefined) return send({ type: "error", id: message.id, error: "unavailable" });
        if (!decided) return send({ type: "error", id: message.id, error: "not_allowed" });
        const cleared = { type: "devices.join.cleared", join: message.join, outcome: message.allow ? "allowed" : "denied" };
        for (const other of host.homeCtx.getWebSockets()) {
          if (other !== ws && attached(other).node === node && host.pcJoinKey(other) === key) host.pushToSocket(other, JSON.stringify(cleared));
        }
        return send({ ...cleared, id: message.id });
      }
      const endorse = message.endorse && typeof message.endorse === "object" ? { nonce: message.endorse.nonce, signature: message.endorse.signature } : undefined;
      const decided = await host.directory().linkDecide(message.join, node, message.fingerprint, message.allow, endorse).catch(() => undefined);
      if (decided === undefined) return send({ type: "error", id: message.id, error: "unavailable" });
      if (!decided) return send({ type: "devices.join.cleared", id: message.id, join: message.join, outcome: "expired" });
      const outcome = message.allow ? "allowed" : "denied";
      for (const other of host.homeCtx.getWebSockets()) if (other !== ws && attached(other).node === node) host.pushToSocket(other, JSON.stringify({ type: "devices.join.cleared", join: message.join, outcome }));
      send({ type: "devices.join.cleared", id: message.id, join: message.join, outcome, ...(decided.endorsed ? { approval_key: "trusted" } : {}) });
      if (!message.allow) return;
      await host.deviceAdded(decided.install, decided.kind ?? null, decided.name);
      if (decided.endorsed) {
        const item: ActivityItem = { id: `approval:${decided.install.slice(0, 12)}`, at: Date.now(), app: "remy", text: `Approval key added on ${decided.name}.`, undoable: false };
        host.pushDeviceActivity(item);
      }
      return host.pushDevices();
    }
    case "runners.invite": {
      const gate = host.runnerGate, setup = pcSetup(host.homeEnv);
      if (!gate || !setup || !home || !(await host.admitted(ws, true))) return send({ type: "error", id: message.id, error: "unavailable" });
      const invited = await gate.invite(home);
      return send({ type: "runners.invite", id: message.id, ...invited, ...("code" in invited && { command: setup.command }) });
    }
    case "runners.remove": {
      const gate = host.runnerGate;
      if (!gate || !home || typeof message.runner !== "string" || !message.runner.startsWith(GATED)) return send({ type: "error", id: message.id, error: "unavailable" });
      // Each step can be done again, for a removal that was cut off between them.
      await gate.remove(home, message.runner);
      host.runnerLeft(message.runner);
      host.core().runners.removed(message.runner);
      host.gitHubMacGone(message.runner, home);
      return send({ type: "ok", id: message.id });
    }
    case "device.nickname": return nicknameComputer(host, ctx, message);
    case "device.remove": {
      if (!home || !node) return send({ type: "error", id: message.id, error: "unavailable" });
      if (typeof message.device !== "string" || message.device === node) return send({ type: "error", id: message.id, error: message.device === node ? "this_device" : "invalid" });
      const removed = await host.directory().deviceRemove(home, message.device).catch(() => "unavailable" as const);
      if (removed !== "removed") return send({ type: "error", id: message.id, error: removed });
      host.bots.stopNode(message.device);
      host.endWork(message.device);
      host.gitHubMacGone(message.device, home);
      for (const other of host.homeCtx.getWebSockets()) {
        if (attached(other).node !== message.device) continue;
        host.revokedScanSockets.add(other);
        host.dropped(other);
        other.close(4003, "removed");
      }
      await host.invalidateGoogleScans(message.device);
      host.endWork(message.device);
      host.retired(message.device);
      const { [message.device]: _removed, ...kept } = (await host.homeCtx.storage.get<Record<string, Seen>>(NODES_SEEN)) ?? {};
      await host.homeCtx.storage.put(NODES_SEEN, kept);
      await host.homeCtx.storage.delete([toolsKey(message.device), pushKey(message.device)]);
      console.log(JSON.stringify({ event: "device_removed_by", by: node.slice(0, 12), install: message.device.slice(0, 12) }));
      await host.pushDevices(undefined, ws);
      const devices = await host.deviceList(home).catch(() => []);
      return send({ type: "devices", id: message.id, devices: mine(devices, node) });
    }
  }
}
