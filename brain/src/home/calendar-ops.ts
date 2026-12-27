import { type ActivityItem, connectionKey, ComposioError } from "../apps.ts";
import { ACCEPT_MS, type GoogleCalendarRoute, InviteMoved, localDay, nextDay, Refusal, startOfDay } from "../calendar.ts";
import { type Execute, type Kept, feedFailure } from "../feed.ts";
import { answerInvite, invitePress } from "../invites.ts";
import type { EventAsk } from "../event-contract.ts";
import { type EventEdits, eventPress, eventWrite, onGoogle } from "../event-edit.ts";
import { sha256 } from "../homes.ts";
import type { MailSource } from "../mail-source.ts";
import * as rows from "../did.ts";
import { CALENDAR_CHECK_MS, CALENDAR_DAYS, CALENDAR_SEARCH_MS, UNCONFIRMED_HIDE_MS } from "./constants.ts";
import { answerWrite, attached, sameKeys } from "./helpers.ts";
import type { InviteShown, Rsvp } from "./types.ts";
import type { MailServices } from "./mail-services.ts";

interface CalendarHost extends Pick<MailServices,
  | "apps" | "calendar" | "changed" | "cloudReads" | "connectScanCapable" | "coreOn" | "feed" | "feedChanged"
  | "gmailInventory" | "gmailInventoryRead" | "gmailUnlinks" | "homeCtx" | "inviteAnswered" | "mailboxCheck"
  | "openSuggestions" | "outlookSources" | "pushToSocket" | "suggestions" | "tasks" | "updateGeneration" | "wiped"
> {
  didChange(message: object, entry: rows.Row | undefined): void;
  calendarNow(home: string | undefined, timeZone: string): Promise<Record<string, unknown>>;
  tasksNow(home: string | undefined, timeZone: string): Promise<Record<string, unknown>>;
}

/** The connected apps, and a runner for the calendar's and tasks' own reads and writes; none without Composio. */
export async function cloud(host: CalendarHost, home: string | undefined, canDispatch?: () => boolean, signal?: AbortSignal): Promise<{ apps: string[]; run?: Execute }> {
  const apps = await host.apps(home, true, canDispatch);
  if (!apps) return { apps: [] };
  return { apps: (await apps.connected()).map((app) => app.slug), run: (tool, args) => apps.execute(tool, args, signal) };
}

export async function cloudReads(host: CalendarHost, home: string | undefined, checkCalendar = true, canDispatch?: () => boolean, signal?: AbortSignal,
  preferredCalendar?: string, requireSelectedCalendar = false): Promise<{
  apps: string[]; feedApps: string[]; run?: Execute; gmail: MailSource[]; gmailCurrent?: () => boolean; outlook?: MailSource[]; google?: GoogleCalendarRoute; calendarUnavailable?: boolean;
}> {
  const current = host.feed.current();
  const outlookInventory = checkCalendar ? host.calendar.cache.outlookInventory() : undefined;
  const unchanged = () => current();
  const check = host.mailboxCheck(home);
  const read = host.gmailInventoryRead;
  const generation = host.updateGeneration;
  const client = await host.apps(home, true, canDispatch);
  if (!client) return { apps: [], feedApps: [], gmail: [], gmailCurrent: () => generation === host.updateGeneration && read >= (host.gmailInventory?.read ?? 0) };
  const [active, outlook] = await Promise.all([client.activeAccounts(signal, requireSelectedCalendar),
    requireSelectedCalendar ? [] : host.outlookSources(home, signal, canDispatch)]);
  const calendars = active.filter(({ app }) => app === "googlecalendar");
  const mailboxes = active.filter(({ app }) => app === "gmail");
  const gmail = await Promise.all(mailboxes.map(async ({ app, id }): Promise<MailSource> => {
    const source: MailSource = {
      app: "gmail", account: id, key: await sha256(id), multi: active.filter((account) => account.app === app).length > 1,
      run: (tool: string, args: Record<string, unknown>, deadline?: AbortSignal) => {
        if (source.allowed?.() === false) throw new Refusal("That Gmail connection changed. Refresh Inbox.");
        return client.execute(tool, args, signal && deadline ? AbortSignal.any([signal, deadline]) : deadline ?? signal, { app, id });
      },
    };
    return source;
  }));
  const keys = new Set(gmail.map((source) => source.key));
  await check(active);
  const known = host.gmailInventory?.keys;
  const revision = known && sameKeys(known, keys) ? known : keys;
  const gmailCurrent = () => !host.gmailUnlinks && generation === host.updateGeneration && host.gmailInventory?.keys === revision;
  for (const source of gmail) source.allowed = () => gmailCurrent() && !host.wiped && current(`gmail:${source.key}:`);
  const defaultId = checkCalendar && calendars.length
    ? await client.connectedAccount("googlecalendar", signal).catch(() => undefined) : undefined;
  const selected = calendars.find(({ id }) => id === defaultId);
  const route = preferredCalendar !== undefined && preferredCalendar !== selected?.id ? undefined
    : selected ?? (!requireSelectedCalendar && checkCalendar && calendars.length === 1 ? calendars[0] : undefined);
  const calendarUnavailable = checkCalendar && calendars.length > 0 && !route;
  const googleKey = route && await sha256(route.id);
  if (!unchanged()) throw new Refusal("A connection changed. Refresh and try again.");
  if (outlookInventory) {
    const outlookAccounts = active.filter(({ app }) => app === "outlook");
    outlookInventory(outlookAccounts.length === 1 ? outlookAccounts[0].id : false);
  }
  const apps = [...new Set(active.map(({ app }) => app))].filter((app) => app !== "googlecalendar" || route);
  return {
    apps, gmail, gmailCurrent, outlook, calendarUnavailable,
    feedApps: [...apps.filter((app) => (app !== "googlecalendar" || selected) && app !== "outlook"), ...(outlook.length ? ["outlook"] : [])],
    google: route && googleKey ? {
      account: route, key: googleKey, writable: route.id === selected?.id,
      run: (tool, args, deadline) => client.execute(tool, args, signal && deadline ? AbortSignal.any([signal, deadline]) : deadline ?? signal, route),
    } : undefined,
    run: (tool, args) => client.execute(tool, args, signal),
  };
}

/** Searches every connected Google Calendar account, the selected one first, and drops what an account that left meanwhile returned. */
export async function findEvents(host: CalendarHost, home: string | undefined, query: string, timeZone: string, superseded: AbortSignal) {
  const client = await host.apps(home);
  if (!client) return { events: [], failed: true };
  const connected = async (signal: AbortSignal) => (await client.activeAccounts(signal)).filter(({ app }) => app === "googlecalendar");
  const deadline = AbortSignal.any([superseded, AbortSignal.timeout(CALENDAR_SEARCH_MS)]);
  const accounts = await connected(deadline);
  if (!accounts.length) return { events: [], accounts: [], failed: false };
  const selected = await client.connectedAccount("googlecalendar", deadline).catch(() => undefined);
  const routes = await Promise.all(accounts.sort((a, b) => Number(b.id === selected) - Number(a.id === selected)).map(async (account): Promise<GoogleCalendarRoute> => ({
    account, key: await sha256(account.id), writable: account.id === selected,
    run: (tool, args) => client.execute(tool, args, deadline, account),
  })));
  const found = await host.calendar.find(routes, query, timeZone);
  const left = await connected(AbortSignal.any([superseded, AbortSignal.timeout(CALENDAR_CHECK_MS)]));
  const searched = left.filter(({ id }) => accounts.some((account) => account.id === id));
  const still = new Set(await Promise.all(searched.map(({ id }) => connectionKey("googlecalendar", id))));
  return { ...found, accounts: [...still], events: found.events.filter((event) => still.has(event.connection_key)) };
}

/** The brain's half of the calendar, for the range the window last asked for. */
export function calendarNow(host: CalendarHost, home: string | undefined, timeZone: string): Promise<Record<string, unknown>> { return host.calendar.cache.settled(async (current) => {
  const today = startOfDay(localDay(Date.now(), timeZone), timeZone);
  const { from, to } = (await host.homeCtx.storage.get<{ from: number; to: number }>("calendarRange")) ?? { from: today, to: today + CALENDAR_DAYS * 24 * 60 * 60 * 1000 };
  const { apps, run, google } = await host.cloudReads(home);
  current();
  return { from, to, ...(await host.calendar.get(apps, run, from, to, timeZone, false, google, (events, start, end, complete) => {
    if (!google || host.wiped || !host.suggestions.reconcileCalendarConnect(google.key, start, end, events, complete)) return;
    for (const ws of host.homeCtx.getWebSockets()) if (attached(ws).home === home && host.connectScanCapable(attached(ws))) {
      host.pushToSocket(ws, JSON.stringify({ type: "suggestions", suggestions: host.openSuggestions(ws) }));
    }
  })) };
}); }

export async function inviteRoute(host: CalendarHost, home: string | undefined, id: string, timeZone: string) {
  let current: ReturnType<CalendarHost["calendar"]["inviteCheck"]> | undefined, refilled: Kept | undefined;
  const { apps, run, google } = await host.cloudReads(home, true, () => current?.(refilled, timeZone) ?? true);
  const invite = host.feed.item(id, true);
  if (google && invite?.ref?.calendar === "primary" && invite.due_at !== undefined && !host.calendar.cached(id, google)) {
    refilled = invite;
    const day = localDay(invite.due_at, timeZone);
    await host.calendar.cachePrimaryInvite(google, id, startOfDay(day, timeZone), startOfDay(nextDay(nextDay(day)), timeZone), timeZone);
  }
  current = host.calendar.inviteCheck(id, google);
  return { apps, run, google, current };
}

/**
 * Accepts an invite on the press itself: its row said what, when and whose it is, so there is nothing left to ask.
 * Google is read first. If any of that differs by now, or it no longer waits for him, nothing is sent and the row is read again.
 */
export async function acceptShown(host: CalendarHost, ws: WebSocket, home: string | undefined, item: Kept, shown: InviteShown, timeZone: string, live?: () => boolean): Promise<ActivityItem> {
  const pressed = Date.now();
  const { google } = await host.cloudReads(home);
  if (!google?.writable || !item.id.startsWith(`googlecalendar:${google.key}:`)) throw new Refusal("Refresh the calendar first.");
  const within = (ms: number): Execute => (tool, args) => google.run(tool, args, AbortSignal.timeout(ms));
  const now = await host.feed.invite(within(ACCEPT_MS.read), item, timeZone).catch((error) => {
    console.error(JSON.stringify({ event: "invite_read_failed", ...feedFailure(error) }));
    throw new Refusal("Couldn't check that invite in Google Calendar, so nothing was sent. Try again.");
  });
  if (!now || shown.title !== now.title || shown.start !== now.due_at || shown.end !== now.end_at || Boolean(shown.all_day) !== Boolean(now.all_day) || shown.from !== now.from?.id) {
    await host.feed.moved("googlecalendar", google.key);
    void host.feedChanged(home);
    throw new Refusal(now ? "That invite has changed. Check it, then accept it again." : "That invite no longer needs an answer.");
  }
  if (ws.readyState >= 2 || live?.() === false) throw new Refusal("Stopped before answering the invite.");
  if (Date.now() - pressed > ACCEPT_MS.before) throw new Refusal("That took too long, so nothing was sent. Try again.");
  const accepted = await host.calendar.accept(google, now, timeZone, () => host.feed.inviteEvent(within(ACCEPT_MS.reread), now));
  if (!accepted.verified) await host.feed.moved("googlecalendar", google.key);
  return accepted;
}

/**
 * Answers an invite on the press itself, in the Google account it came to, whichever is selected. Every window of the home hears the
 * answer; a refusal or a failure is only the pressing one's.
 */
export async function answerShown(host: CalendarHost, coreSockets: () => WebSocket[], ws: WebSocket, home: string | undefined, message: Rsvp, timeZone: string, live?: () => boolean): Promise<void> {
  if (!host.coreOn || !attached(ws).core) throw new Refusal("Answering an invite this way isn't on.");
  const press = invitePress(message, Date.now());
  const route = async (): Promise<GoogleCalendarRoute> => {
    const client = await host.apps(home);
    const accounts = await client?.activeAccounts(AbortSignal.timeout(ACCEPT_MS.read)).catch(() => undefined);
    if (!client || !accounts) throw new Refusal("Couldn't check Google Calendar, so nothing was sent. Try again.");
    const keys = await Promise.all(accounts.map(async ({ app, id }) => app === "googlecalendar" ? sha256(id) : undefined));
    const account = accounts[keys.indexOf(press.key)];
    if (!account) throw new Refusal("That Google Calendar account isn't connected, so nothing was sent.");
    return { account, key: press.key, writable: true, run: (tool, args, deadline) => client.execute(tool, args, deadline, account) };
  };
  const reread = () => host.feed.moved("googlecalendar", press.key).catch(() => {});
  const sent = await answerInvite(host.calendar, route, press, timeZone, () => ws.readyState >= 2 || live?.() === false).catch((error) => {
    if (error instanceof InviteMoved) host.homeCtx.waitUntil(reread().then(() => host.feedChanged(home)));
    throw error;
  });
  const { answer, scope, shown: { series } } = press;
  const unconfirmed = sent?.item.verified === false;
  const write = answerWrite(message);
  host.didChange(message, sent && rows.written(write, { ...sent.item, text: sent.said }, undefined, unconfirmed ? "unconfirmed" : "done"));
  const answered = { type: "event.answered", event: message.event, answer, scope, ...(scope === "all" ? { series } : {}), ...(unconfirmed ? { unconfirmed } : {}), ...(sent ? {} : { kept: true }) };
  host.pushToSocket(ws, JSON.stringify({ ...answered, id: message.id }));
  for (const other of coreSockets()) if (other !== ws && attached(other).home === home) host.pushToSocket(other, JSON.stringify(answered));
  if (unconfirmed) host.homeCtx.waitUntil(reread());
  void host.inviteAnswered(home, [...new Set([write.event, ...(scope === "all" ? host.feed.inSeries(press.key, series!) : [])])], unconfirmed ? UNCONFIRMED_HIDE_MS : undefined);
  if (!(ws.readyState >= 2)) await host.changed(ws, home, timeZone, sent?.item, ["calendar"]);
}

/** Opens, saves or deletes one event on the selected Google account. Whatever comes of a change, the window gets the calendar read again. */
export async function eventEdited(host: CalendarHost, eventEdits: EventEdits, ws: WebSocket, home: string | undefined, message: EventAsk, timeZone: string, live?: () => boolean): Promise<void> {
  if (!host.coreOn || !attached(ws).core) throw new Refusal("Changing an event this way isn't on.");
  const at = Date.now(), { id, event } = message;
  const { google } = await host.cloudReads(home);
  const on = onGoogle(google, message);
  const reply = (rest: object) => host.pushToSocket(ws, JSON.stringify({ id, ...(event ? { event } : {}), ...rest }));
  if (message.type === "event.open") return void reply({ type: "event.opened", details: await eventEdits.details(google!, on.calendar, on.event ?? "", timeZone) });
  const press = eventPress({ ...message, ...on }, at), stopped = () => ws.readyState >= 2 || live?.() === false;
  const refresh = async (item?: ActivityItem) => {
    host.calendar.forget(google!);
    host.homeCtx.waitUntil(host.feed.moved("googlecalendar", google!.key).catch(() => {}).then(() => host.feedChanged(home)));
    if (!(ws.readyState >= 2)) await host.changed(ws, home, timeZone, item, ["calendar"]);
  };
  const { item, half } = await (message.type === "event.save" ? eventEdits.save(google!, press, timeZone, stopped) : eventEdits.remove(google!, press, timeZone, stopped)).catch((error) => {
    host.homeCtx.waitUntil(refresh());
    throw error;
  });
  host.didChange(message, rows.written(eventWrite(message), item));
  reply({ type: "event.saved", ...(half ? { half } : {}), said: item.text });
  await refresh(item);
}

export async function tasksNow(host: CalendarHost, home: string | undefined, timeZone: string): Promise<Record<string, unknown>> {
  const current = host.tasks.cache.guard();
  const { apps, run } = await host.cloudReads(home, false);
  current();
  return host.tasks.get(apps, run, timeZone);
}

/** A change the window didn't ask for: its receipt, then the brain's half of the calendar or the tasks, without an id. */
export async function changed(host: CalendarHost, ws: WebSocket, home: string | undefined, timeZone: string, item: ActivityItem | undefined, what: ("calendar" | "tasks")[]): Promise<void> {
  if (item) ws.send(JSON.stringify({ type: "activity", item }));
  try {
    if (what.includes("calendar")) ws.send(JSON.stringify({ type: "calendar", ...(await host.calendarNow(home, timeZone)) }));
    if (what.includes("tasks")) ws.send(JSON.stringify({ type: "tasks", ...(await host.tasksNow(home, timeZone)) }));
  } catch (error) {
    console.error(JSON.stringify({ event: "plans_push_failed", error: error instanceof ComposioError ? error.logged : error instanceof Error ? error.name : "error" }));
  }
}
