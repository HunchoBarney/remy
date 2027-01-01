import type { ActivityItem } from "../apps.ts";
import { type Ask, type Calendar, type GoogleCalendarRoute, madeEvent, Refusal, REMY_DELETE_EVENT, type Undos } from "../calendar.ts";
import { deletePressed, deleteReview, type PressedDelete } from "../calendar-delete.ts";
import { readYear } from "../calendar-year.ts";
import { type Errand, type ErrandLookup, errand, taskNote, taskRequest } from "../errand.ts";
import type { EventAsk } from "../event-contract.ts";
import type { Execute, Related } from "../feed.ts";
import { type Budget, keysClient } from "../keys.ts";
import { RANK, type Rank } from "../line.ts";
import { requestLocation } from "../location.ts";
import { madeTask, REMY_DELETE_TASK, type Tasks } from "../tasks.ts";
import type { Place } from "../weather.ts";
import { ERRAND_KEEP_MS } from "./constants.ts";
import { attached, windowTask } from "./helpers.ts";
import type { Env } from "./env.ts";
import type { PendingConfirm, Rsvp, SavedCleanup } from "./types.ts";
import type { WindowContext, WindowInputMessage } from "./window-shared.ts";

type CalendarWindowMessage = Extract<
  WindowInputMessage,
  { type: "calendar.get" | "calendar.find" | "calendar.create" | "calendar.update" | "calendar.delete" | "event.rsvp" | "event.open" | "event.save" | "event.delete" | "calendar.show" | "tasks.get" | "tasks.create" | "tasks.update" | "tasks.complete" | "task.errand" | "task.help" }
>;

interface WindowCalendarHost {
  readonly homeCtx: DurableObjectState;
  readonly homeEnv: Env;
  readonly calendar: Calendar;
  readonly tasks: Tasks;
  readonly undos: Undos;
  readonly eventSearches: WeakMap<WebSocket, AbortController>;
  errandsLooking: Map<string, ErrandLookup>;
  readonly coreOn: boolean;
  wiped: boolean;
  cloud(home: string | undefined, canDispatch?: () => boolean, signal?: AbortSignal): Promise<{ apps: string[]; run?: Execute }>;
  cloudReads(home: string | undefined, checkCalendar?: boolean, canDispatch?: () => boolean, signal?: AbortSignal): Promise<{ apps: string[]; run?: Execute; google?: GoogleCalendarRoute; calendarUnavailable?: boolean }>;
  pushToSocket(ws: WebSocket, frame: string): boolean;
  findEvents(home: string | undefined, query: string, timeZone: string, superseded: AbortSignal): Promise<{ events: unknown[]; failed: boolean }>;
  calendarNow(home: string | undefined, timeZone: string): Promise<Record<string, unknown>>;
  didWrite(message: { type: string; id: string }, item: ActivityItem): void;
  ask(ws: WebSocket, ask: Omit<Ask, "kind" | "receipt"> & { kind?: "send" | "other"; receipt?: Ask["receipt"] }, before?: PendingConfirm, run?: SavedCleanup["run"]): void;
  answerShown(ws: WebSocket, home: string | undefined, message: Rsvp, timeZone: string, live?: () => boolean): Promise<void>;
  inviteRoute(home: string | undefined, id: string, timeZone: string): Promise<{ apps: string[]; run?: Execute; google?: GoogleCalendarRoute }>;
  inviteAnswered(home: string | undefined, answered: string | string[], hideMs?: number): Promise<void>;
  eventEdited(ws: WebSocket, home: string | undefined, message: EventAsk, timeZone: string, live?: () => boolean): Promise<void>;
  tasksNow(home: string | undefined, timeZone: string): Promise<Record<string, unknown>>;
  errandFor(key: string): Promise<Errand | undefined>;
  budget(home: string | undefined): Budget | undefined;
  inLine(install: string | undefined, rank: Rank | (() => Rank)): Parameters<typeof keysClient>[6];
  answer(ws: WebSocket, id: string, text: string, apps: string[], via?: "voice" | "typed", lookingAt?: unknown, aside?: string, speechTrusted?: boolean, devicePlace?: { place: unknown; timeZone: unknown }, confirmId?: string, work?: undefined, speechFinal?: boolean, task?: string): Promise<unknown>;
}

async function handleCalendarWrite(
  host: WindowCalendarHost,
  ctx: WindowContext,
  message: Extract<CalendarWindowMessage, { type: "calendar.create" | "calendar.update" | "calendar.delete" }>,
): Promise<void> {
  const { send, home, timeZone } = ctx;
  const card = message.type === "calendar.create" && message.dedupe === true;
  const manual = card && message.recheck === true && typeof message.manual_key === "string" && message.manual_key.startsWith("manual:")
    ? message.manual_key.slice(0, 200) : undefined;
  const key = manual ?? (card && typeof message.key === "string" ? message.key.slice(0, 200) : undefined);
  const recheck = key && message.recheck === true;
  const prior = key ? host.undos.receipt(key) : undefined;
  if (prior === "pending") throw new Refusal("Remy is still waiting to hear whether this was added. Check your calendar before adding it again.");
  if (prior && !recheck) return send({ type: "calendar", id: message.id, ...(await host.calendarNow(home, timeZone)), made: prior });
  if (prior && prior.verified !== true) throw new Refusal("Not confirmed. Check your calendar before adding it again.");
  const claim = key && recheck ? () => {
    const current = host.undos.receipt(key);
    if (current === "pending" || current?.activity !== prior?.activity) throw new Refusal("Another request is adding this event. Check your calendar.");
    host.undos.claim(key);
  } : undefined;
  if (key && !recheck) host.undos.claim(key);
  const bound = host.calendar.presses.get(message);
  const current = bound && (() => ctx.admission?.live() !== false && bound.current());
  const { apps, run, google } = await host.cloudReads(home, true, current);
  if (current && !current()) throw new Refusal("Refresh the calendar first.");
  const item = message.type === "calendar.create"
    ? await host.calendar.create(apps, run, message.event, timeZone, card && !manual, google, card, claim)
    : await host.calendar.update(apps, run, message.event, timeZone, google, bound);
  const action = host.undos.peek(item.id);
  const row = card && action?.tool === REMY_DELETE_EVENT ? host.calendar.ownRow(String(action.arguments.id)) : undefined;
  const undo = Boolean(action) && !item.existing && (!card || row !== undefined);
  if (card && undo) host.undos.card(item.id, { ...madeEvent(message.event), row });
  const made = { activity: item.id, ...(item.existing ? { existing: true as const } : {}), verified: item.verified === true, undo };
  if (key) host.undos.keepReceipt(key, made);
  host.didWrite(message, item);
  send({ type: "calendar", id: message.id, ...(await host.calendarNow(home, timeZone)), ...(message.type === "calendar.create" ? { made: recheck ? { ...made, request: message.id } : made } : {}) });
  return send({ type: "activity", item });
}

const errandInput = (task: NonNullable<ReturnType<typeof windowTask>>) => JSON.stringify([task.title, task.notes, task.due, task.due_all_day]);
const errandPrefix = (id: string) => "v2:" + JSON.stringify([id]) + ":";
async function errandKey(id: string, input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return errandPrefix(id) + Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function handleTaskErrand(
  host: WindowCalendarHost,
  ctx: WindowContext,
  message: Extract<CalendarWindowMessage, { type: "task.errand" }>,
): Promise<void> {
  const { ws, send, home, timeZone } = ctx;
  const task = windowTask(message.task);
  if (!task) return send({ type: "error", id: message.id, error: "That task has gone." });
  if (host.homeEnv.WEB_SEARCH_SOURCES !== "on") return send({ type: "error", id: message.id, error: "Remy can't look this up yet." });
  const input = errandInput(task);
  let lookup = host.errandsLooking.get(task.id);
  if (!lookup || lookup.input !== input || ![...lookup.requests.keys()].some((socket) => socket.readyState < 2)) {
    if (lookup) lookup.superseded = true;
    const { install, macPlace, ipPlace, locationTimeZone } = attached(ws);
    const requests = new Map([[ws, message.id]]);
    const live = () => !pending.superseded && !host.wiped && [...requests.keys()].some((socket) => socket.readyState < 2);
    const pending: ErrandLookup = {
      input, requests, superseded: false,
      result: Promise.resolve().then(async () => {
        const key = await errandKey(task.id, input);
        const kept = await host.errandFor(key);
        if (!live()) return;
        if (kept) return kept;
        const place = requestLocation(macPlace, ipPlace, macPlace || ipPlace ? undefined : await host.homeCtx.storage.get<Place>("placeSet"), locationTimeZone);
        if (!live()) return;
        const { verificationFailed, ...value } = await errand(keysClient(host.homeEnv, install, undefined, undefined, host.budget(home), undefined, host.inLine(install, RANK.first)), host.homeEnv.MODEL, task, Date.now(), timeZone, place);
        if (!live()) return;
        if (verificationFailed) throw new Refusal("I couldn't verify an answer for this task. Try again.");
        if (!value.facts.length && !value.options.length) return value;
        const saved = await host.homeCtx.storage.get<Record<string, Errand>>("errands") ?? {};
        if (!live()) return;
        for (const [old, one] of Object.entries(saved)) {
          if (old.includes("\n") || old.startsWith(errandPrefix(task.id)) || Date.now() - one.checked_at >= ERRAND_KEEP_MS) delete saved[old];
        }
        await host.homeCtx.storage.put("errands", { ...saved, [key]: value });
        return value;
      }).finally(() => {
        if (host.errandsLooking.get(task.id) === pending) host.errandsLooking.delete(task.id);
      }),
    };
    host.errandsLooking.set(task.id, lookup = pending);
  } else {
    lookup.requests.set(ws, message.id);
  }
  try {
    const value = await lookup.result;
    if (!lookup.superseded && !host.wiped && ws.readyState < 2 && value) return send({ type: "errand", id: message.id, task: task.id, ...value });
  } catch (error) {
    if (!lookup.superseded && !host.wiped && ws.readyState < 2) throw error;
  }
  if (!host.wiped && ws.readyState < 2) return send({ type: "error", id: message.id, error: "This task changed. Open it again." });
}

export async function handleCalendarWindow(host: WindowCalendarHost, ctx: WindowContext, message: CalendarWindowMessage): Promise<void> {
  const { ws, send, home, timeZone, admission } = ctx;
  switch (message.type) {
    case "calendar.get":
      return host.calendar.cache.settled(async (current) => {
        const { apps, run, google, calendarUnavailable } = await host.cloudReads(home);
        current();
        if (calendarUnavailable) throw new Refusal("Couldn't check Google Calendar on this connection. Try again.");
        const from = Number(message.from);
        const to = Number(message.to);
        if (message.year === true) {
          const year = await readYear(host.calendar, { apps, run, google }, from, to, timeZone, message.retry === true);
          return send({ type: "calendar", id: message.id, from, to, ...year });
        }
        const checkToday = message.check_today === true;
        const { also } = message;
        const both = checkToday && also ? await host.calendar.get(apps, run, Number(also.from), Number(also.to), timeZone, true, google, undefined, true).then(() => true, () => false) : false;
        const check = both ? "just_read" : checkToday && message.open === true ? "days" : checkToday;
        let searching: Promise<Map<string, Related[]>> | undefined;
        const calendar = await host.calendar.get(apps, run, from, to, timeZone, true, google, undefined, check, message.retry === true, message.prep === "later" ? (prep) => {
          prep.catch(() => {});
          searching = prep;
        } : undefined);
        if (!checkToday) await host.homeCtx.storage.put("calendarRange", { from, to });
        current();
        if (checkToday) calendar.calendars = calendar.calendars.map((source) => ({ ...source, manual: true }));
        send({ type: "calendar", id: message.id, from, to, ...calendar, ...(both ? { also_read: true } : {}) });
        if (searching) {
          host.homeCtx.waitUntil(searching.then((found) => {
            const prep = Object.fromEntries([...found].filter(([, rows]) => rows.length));
            if (Object.keys(prep).length && !host.wiped && attached(ws).home === home) host.pushToSocket(ws, JSON.stringify({ type: "calendar.prep", prep }));
          }).catch(() => {}));
        }
      });
    case "calendar.find": {
      if (!host.coreOn || !attached(ws).core) throw new Refusal("Calendar search isn't on.");
      host.eventSearches.get(ws)?.abort();
      const search = new AbortController();
      host.eventSearches.set(ws, search);
      const query = String(message.query ?? "").trim().slice(0, 200);
      const found = query ? await host.findEvents(home, query, timeZone, search.signal) : { events: [], failed: false };
      return send({ type: "calendar.found", id: message.id, ...found, failed: found.failed || undefined });
    }
    case "calendar.create":
    case "calendar.update":
      return handleCalendarWrite(host, ctx, message);
    case "calendar.delete": {
      const target = String(message.event?.calendar ?? "");
      const googleTarget = target.startsWith("googlecalendar:");
      const press = Array.isArray(message.seen) ? message as unknown as PressedDelete : undefined;
      const pressed = press && target.startsWith("outlook:") ? host.calendar.remove(message.event, timeZone, undefined, true) : undefined;
      const review = press && pressed && "prompt" in pressed ? deleteReview(host.calendar, pressed, press, host.calendar.presses.get(message)) : undefined;
      const stopped = () => ws.readyState >= 2 || admission?.live() === false;
      const { google, run } = googleTarget || message.seen ? await host.cloudReads(home, true, review && ((read?: boolean) => !stopped() && review.canDispatch(read))) : {};
      if (ws.readyState >= 2) return;
      if (admission?.live() === false) throw new Refusal("Stopped before deleting the event.");
      if (googleTarget && !google?.writable) throw new Refusal("Refresh the calendar first.");
      if (review && !review.current()) throw new Refusal("Refresh the calendar first.");
      const asked = pressed ?? host.calendar.remove(message.event, timeZone, google);
      const done = press && "prompt" in asked ? await deletePressed(host.calendar, asked, press, run, timeZone, stopped, review) : asked;
      if ("prompt" in done && done.action.tool === "OUTLOOK_DELETE_CALENDAR_EVENT" && !host.calendar.reviews.has(done.action)) throw new Refusal("Refresh the calendar first.");
      if ("prompt" in done) host.ask(ws, done);
      else host.didWrite(message, done);
      send({ type: "calendar", id: message.id, ...(await host.calendarNow(home, timeZone)), ...("prompt" in done ? {} : { deleted: true }) });
      if (!("prompt" in done)) send({ type: "activity", item: done });
      return;
    }
    case "event.rsvp": {
      if (message.shown !== undefined) return host.answerShown(ws, home, message, timeZone, admission?.live);
      const id = String(message.event ?? "");
      const { apps, run, google } = await host.inviteRoute(home, id, timeZone);
      const item = await host.calendar.rsvp(apps, run, id, message.answer, timeZone, google);
      host.didWrite(message, item);
      const [calendar] = await Promise.all([host.calendarNow(home, timeZone), host.inviteAnswered(home, id)]);
      send({ type: "calendar", id: message.id, ...calendar });
      return send({ type: "activity", item });
    }
    case "event.open":
    case "event.save":
    case "event.delete":
      return host.eventEdited(ws, home, message, timeZone, admission?.live);
    case "calendar.show":
      host.calendar.show(String(message.calendar ?? ""), message.shown !== false);
      return send({ type: "calendar", id: message.id, ...(await host.calendarNow(home, timeZone)) });
    case "tasks.get":
      return send({ type: "tasks", id: message.id, ...(await host.tasksNow(home, timeZone)) });
    case "tasks.create":
    case "tasks.update":
    case "tasks.complete": {
      const card = message.type === "tasks.create" && message.dedupe === true;
      const key = card && typeof message.key === "string" ? message.key.slice(0, 200) : undefined;
      const prior = key ? host.undos.receipt(key) : undefined;
      if (prior === "pending") throw new Refusal("Remy is still waiting to hear whether this was added. Check your list before adding it again.");
      if (prior) return send({ type: "tasks", id: message.id, ...(await host.tasksNow(home, timeZone)), made: prior });
      if (key) host.undos.claim(key);
      const { apps, run } = await host.cloud(home);
      const item = message.type === "tasks.complete" ? await host.tasks.complete(apps, run, message.task, message.done !== false, timeZone)
        : message.type === "tasks.create" ? await host.tasks.create(apps, run, message.task, timeZone, card) : await host.tasks.update(apps, run, message.task, timeZone);
      const action = host.undos.peek(item.id);
      const row = card && action?.tool === REMY_DELETE_TASK ? host.tasks.ownRow(String(action.arguments.id)) : undefined;
      const undo = Boolean(action) && !item.existing && (!card || row !== undefined);
      if (card && undo) host.undos.card(item.id, { ...madeTask(message.task), row });
      const made = { activity: item.id, ...(item.existing ? { existing: true as const } : {}), verified: item.verified === true, undo };
      if (key) host.undos.keepReceipt(key, made);
      host.didWrite(message, item);
      send({ type: "tasks", id: message.id, ...(await host.tasksNow(home, timeZone)), ...(message.type === "tasks.create" ? { made } : {}) });
      return send({ type: "activity", item });
    }
    case "task.errand":
      return handleTaskErrand(host, ctx, message);
    case "task.help": {
      const task = windowTask(message.task);
      if (!task) return send({ type: "error", id: message.id, error: "That task has gone." });
      const input = errandInput(task);
      const kept = await host.errandFor(await errandKey(task.id, input));
      const looking = host.errandsLooking.get(task.id);
      const found = !looking || looking.input === input ? kept : undefined;
      const request = taskRequest(message.step === true, found);
      if (!request) return send({ type: "error", id: message.id, error: "That lookup has expired. Open the task again." });
      send({ type: "ok", id: message.id });
      return void await host.answer(ws, message.id, request, [], "typed", undefined, "", false, undefined, undefined, undefined, false, taskNote(task, timeZone, found));
    }
  }
}
