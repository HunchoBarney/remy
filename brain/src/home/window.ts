import type { OpenMail } from "../recent-mail.ts";
import { KEYED_ALWAYS, OPEN_WINDOW } from "./constants.ts";
import { attached } from "./helpers.ts";
import { hostedSettings } from "./usage.ts";
import { handleAppsWindow } from "./window-apps.ts";
import { handleCalendarWindow } from "./window-calendar.ts";
import { handleCoreWindow } from "./window-core.ts";
import { handleDevicesWindow } from "./window-devices.ts";
import { handleMailWindow } from "./window-mail.ts";
import { handleMemoryWindow } from "./window-memory.ts";
import type { WindowContext, WindowInputMessage } from "./window-shared.ts";
import type { Attachment, RequestContext } from "./types.ts";
import type { MailServices } from "./mail-services.ts";

type WindowHost = Parameters<typeof handleMemoryWindow>[0] & Parameters<typeof handleDevicesWindow>[0]
  & Parameters<typeof handleCalendarWindow>[0] & Parameters<typeof handleAppsWindow>[0]
  & Parameters<typeof handleMailWindow>[0] & Parameters<typeof handleCoreWindow>[0]
  & { hostedMac(ws: WebSocket): boolean }
  & Pick<MailServices, "updateGeneration" | "feedNow" | "gmailUnlinks" | "gmailInventory" | "updateReads" | "withSaved" | "mayApprove">;

/** The Home window's requests: the chat transcript, connected apps, the feed, confirms, the Memory page, the calendar and tasks. */
export async function handleWindow(host: WindowHost, ws: WebSocket, message: WindowInputMessage,
  { withdrawal, admission, botLive }: Pick<RequestContext, "withdrawal" | "admission" | "botLive">, inventoryRequest?: { order: number; generation: number }): Promise<void> {
  const send = (reply: Record<string, unknown>) => ws.send(JSON.stringify(reply));
  const { home, install, node, timeZone = "America/Los_Angeles" } = (ws.deserializeAttachment() ?? {}) as Partial<Attachment>;
  const mailActions = attached(ws).mailActions === true;
  const generation = host.updateGeneration;
  const inventory = attached(ws).updateInventory;
  let openMail: OpenMail[] = [];
  const feedForWindow = async (kinds?: string[], reportFailure = false, retry = false, includeContacts = false, digest = !kinds?.length && attached(ws).digest === true) => {
    const { gmailCurrent, open = [], ...feed } = await host.feedNow(home, timeZone, kinds, reportFailure, mailActions, retry, attached(ws).bots, includeContacts, digest);
    openMail = open;
    if (host.gmailUnlinks || gmailCurrent?.() === false || generation !== host.updateGeneration || (inventory && inventory !== attached(ws).updateInventory)) {
      delete feed.updates;
      feed.updates_discarded = true;
    } else if (mailActions && inventory && gmailCurrent && message.type === "feed.get" && !kinds?.length && !feed.updates_discarded
      && !feed.partial?.includes("gmail") && host.gmailInventory) {
      host.updateReads.set(ws, { generation, inventory, keys: host.gmailInventory.keys });
    }
    return host.withSaved(feed);
  };
  const open = OPEN_WINDOW.has(message.type)
    || (message.type === "feed.act" && message.action !== "done")
    || (message.type === "run.review" && message.keep !== false);
  if ((!open && !host.mayApprove(ws)) || (KEYED_ALWAYS.has(message.type) && attached(ws).keyed !== true)) {
    console.warn(JSON.stringify({ event: "yes_refused", reason: "unkeyed", type: message.type }));
    return send({ type: "error", id: message.id, error: "device_key_required" });
  }
  const ctx: WindowContext = {
    ws, send, home, install, node, timeZone, mailActions, generation, inventory,
    withdrawal, admission, botLive, inventoryRequest, getOpenMail: () => openMail, feedForWindow,
  };
  switch (message.type) {
    case "hosted.settings":
      return hostedSettings(host, ws, message);
    case "history.get": case "history.delete": case "weather.get": case "place.set":
    case "quick.pin": case "quick.remove": case "memory.list": case "memory.remember":
    case "memory.update": case "memory.forget": case "memory.learning": case "did.get":
      return handleMemoryWindow(host, ctx, message);
    case "devices.list": case "devices.link": case "devices.join.answer":
    case "runners.invite": case "runners.remove": case "device.remove": case "device.nickname":
      return handleDevicesWindow(host, ctx, message);
    case "calendar.get": case "calendar.find": case "calendar.create": case "calendar.update":
    case "calendar.delete": case "event.rsvp": case "event.open": case "event.save":
    case "event.delete": case "calendar.show": case "tasks.get": case "tasks.create":
    case "tasks.update": case "tasks.complete": case "task.errand": case "task.help":
      return handleCalendarWindow(host, ctx, message);
    case "apps.list": case "apps.catalog": case "apps.connect": case "apps.remove":
    case "apps.disconnect": case "scan.status": case "scan.retry":
    case "github.status": case "github.connect": case "github.disconnect": case "github.token":
    case "whoop.status": case "whoop.connect": case "whoop.disconnect": case "whoop.day":
    case "usage.get": case "billing.open":
      return handleAppsWindow(host, ctx, message);
    case "feed.get": case "feed.act": case "feed.draft": case "feed.find":
    case "feed.detail": case "feed.review": case "feed.review.cancel": case "feed.submit": case "feed.send": case "feed.mutes": case "feed.unmute":
      return handleMailWindow(host, ctx, message);
    case "bots.get": case "bots.change": case "confirm.answer": case "activity.undo":
    case "run.review": case "suggestions.get": case "suggestion.act":
    case "suggestion.feedback": case "suggestions.settings": case "catchup.get":
      return handleCoreWindow(host, ctx, message);
  }
}
