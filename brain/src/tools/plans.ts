import type { Tool } from "@openai/agents";
import { type Direct, FINAL, jsonTool as tool, object, type Turn } from "./shared.ts";
import { type ActivityItem, type Calendar, CALENDAR_APPS, type GoogleCalendarRoute, googleScope, instant, localDay, MAX_RANGE, nextDay, Refusal, REMY, startOfDay } from "../calendar.ts";
import { unknownOutcome } from "../apps.ts";
import type { Execute } from "../feed.ts";
import type { Planned } from "../did.ts";
import type { Tasks } from "../tasks.ts";
import { untrusted } from "../untrusted.ts";
import { ADD_FIELDS, ADD_GUIDE, addShared, CHANGE_FIELDS, CHANGE_GUIDE, changeShared, type Events, onHisGoogle, openEvent } from "./events.ts";

/** What the voice tools need from the home: its calendar and tasks, its connected apps, and how a change reaches the window. */
export interface Plans {
  calendar: Calendar;
  tasks: Tasks;
  cloud(calendar?: boolean): Promise<{ apps: string[]; run?: Execute; google?: GoogleCalendarRoute }>;
  timeZone: string;
  /** Events on his Google Calendar with guests and repeats, for Remy and the bots that may use all his accounts. */
  events?: Events;
  /** A change that went through, and what it was for. */
  changed(item: ActivityItem, what: "calendar" | "tasks", thing: Planned): void;
  /** A change the app refused, or never answered (`unsure`); an add unless `change` says otherwise. */
  failed?(what: "calendar" | "tasks", thing: Planned, unsure: boolean, change?: "update" | "complete" | "reopen"): void;
}

const HOUR = 60 * 60 * 1000;
const WHEN = { type: "string", description: "ISO 8601 with offset, or a bare date (YYYY-MM-DD) for a whole day." };
const BARE = /^\d{4}-\d{2}-\d{2}$/;
/** An instant as the Mac node reads it: ISO 8601 to the second, since its date parser refuses milliseconds. */
const seconds = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/** The most to-dos or events one look answers with. */
const SHOWN = 100;
/** The most a glance shows. */
const GLANCE = 25;
const DAY = 24 * HOUR;
/** Whether a tool stopped to ask him, rather than failed. */
const asking = (error: unknown) => error instanceof Error && error.message === "needs consent";

/** `ms` on his clock, as the changes take it: a bare date for a whole day. */
const local = (ms: number, timeZone: string, allDay?: boolean) => {
  if (allDay) return localDay(ms, timeZone);
  const { year, month, day, hour, minute, timeZoneName } = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", timeZoneName: "longOffset",
  }).formatToParts(ms).map(({ type, value }) => [type, value]));
  return `${year}-${month}-${day}T${hour}:${minute}:00${timeZoneName.slice(3) || "+00:00"}`;
};

interface ToDoArgs { action?: string; id?: string; title?: string; due?: string | null; notes?: string }
type AgendaArgs = Parameters<typeof changeShared>[2] & {
  from?: string; to?: string; id?: string; start?: string; end?: string; add_guests?: unknown[];
};
interface AddEventArgs {
  title: string; start: string; end?: string; calendar?: string; place?: string; notes?: string; final?: boolean;
  guests?: unknown[]; repeat?: unknown; email_guests?: boolean;
}
interface AddTaskArgs { title: string; due?: string; list?: string; notes?: string; final?: boolean }

function reader(plans: Plans, turn: Turn) {
  const guarded = <Args extends object>(step: string, work: (args: Args) => Promise<string>) => async (args: Args) => {
    try {
      turn.abort.signal.throwIfAborted();
      turn.onTool?.(step, false);
      return await work(args ?? {});
    } catch (error) {
      if (turn.abort.signal.aborted || asking(error)) throw error;
      turn.uncertain ||= unknownOutcome(error);
      console.error(JSON.stringify({ event: "plan_tool_failed", step, error: error instanceof Error ? error.name : "error" }));
      return error instanceof Refusal ? `Not done: ${error.message}` : "Failed: the app didn't answer.";
    }
  };
  const done = (item: ActivityItem, what: "calendar" | "tasks", thing: Planned) => {
    plans.changed(item, what, thing);
    turn.actions.push(`${item.text}: done`);
    return `${item.text}.`;
  };
  const { timeZone } = plans;
  const shown = (what: string, rows: object[], short: string) =>
    [rows.length ? untrusted(what, rows.slice(0, SHOWN).map((row) => JSON.stringify(row)).join("\n")) : `No ${what} found.`,
      rows.length > SHOWN ? `${rows.length - SHOWN} more aren't shown.` : "", short].filter(Boolean).join("\n");
  const toDos = async () => {
    const { apps, run } = await plans.cloud();
    let missed = false;
    const found = await plans.tasks.get(apps, run, timeZone, true).catch(() => { missed = true; return plans.tasks.get(apps, run, timeZone); });
    return { apps, run, ...found, missed };
  };
  const events = async (from: number, to: number) => {
    const { apps, run, google } = await plans.cloud(true);
    const found = await plans.calendar.get(apps, run, from, to, timeZone, false, google);
    const missed = found.checks?.some(({ status }) => status !== "ok") || apps.some((app) => CALENDAR_APPS[app] && !found.calendars.some(({ source }) => source === app));
    return { ...found, missed };
  };
  return { plans, turn, timeZone, guarded, done, shown, toDos, events };
}
type Reader = ReturnType<typeof reader>;

function glanceTools({ guarded, shown, toDos, events, timeZone }: Reader): Tool[] {
  const none = object({});
  const some = (rows: object[]) => [rows.slice(0, GLANCE), rows.length > GLANCE ? `${rows.length - GLANCE} more aren't shown.` : ""] as const;
  return [
    tool({
      name: "to_dos", description: "The titles and due times of the person's open to-dos.", parameters: none, strict: false,
      execute: guarded("to_dos", async () => {
        const { tasks, missed } = await toDos();
        const [rows, more] = some(tasks.filter((task) => !task.done).map(({ title, due, due_all_day }) => ({ title, ...(due === undefined ? {} : { due: local(due, timeZone, due_all_day) }) })));
        return shown("to-dos", rows, [more, missed ? "One of their task apps couldn't be read, so some may be missing. Say so." : ""].filter(Boolean).join("\n"));
      }),
    }),
    tool({
      name: "agenda", description: "The titles and times of what is on the person's calendar from now until the end of tomorrow.", parameters: none, strict: false,
      execute: guarded("agenda", async () => {
        const now = Date.now();
        const { events: found, missed } = await events(now, startOfDay(nextDay(localDay(now, timeZone), 2), timeZone));
        const [rows, more] = some(found.map(({ title, start, end, all_day }) => ({ title, start: local(start, timeZone, all_day), end: local(all_day ? end - 1 : end, timeZone, all_day) })));
        return shown("events", rows, [more, missed ? "One of their calendars couldn't be read, so some may be missing. Say so." : ""].filter(Boolean).join("\n"));
      }),
    }),
  ];
}

const change = (readOnly: boolean, allowed: string[]) => ({ type: "string", enum: ["list", ...(readOnly ? [] : allowed)] });

function toDosTool({ plans, turn, timeZone, guarded, done, shown, toDos }: Reader, readOnly: boolean): Tool {
  return tool({
    name: "to_dos",
    description: `The person's to-dos, on Remy's own list and in their connected task apps. list: the open ones and what they finished today.${readOnly ? "" : " done and reopen: tick one off, or back on. change: its title, due day or notes. Take id from list. add_task adds one."}`,
    parameters: object({
      action: change(readOnly, ["done", "reopen", "change"]),
      ...(readOnly ? {} : { id: { type: "string" }, title: { type: "string" }, due: { type: ["string", "null"], description: `${WHEN.description} null clears it.` }, notes: { type: "string" } }),
    }, ["action"]),
    strict: false,
    execute: guarded<ToDoArgs>("to_dos", async ({ action, id, title, due, notes }) => {
      const { apps, run, lists, tasks, missed } = await toDos();
      if (action === "list" || readOnly) {
        const names = new Map(lists.map((list) => [list.id, list.name]));
        return shown("to-dos", tasks.map((task) => ({ id: task.id, title: task.title, list: names.get(task.list), ...(task.due === undefined ? {} : { due: local(task.due, timeZone, task.due_all_day) }),
          ...(task.done ? { done: true } : {}), ...(task.notes ? { notes: task.notes.slice(0, 200) } : {}) })), missed ? "One of their task apps couldn't be read, so some may be missing. Say so." : "");
      }
      const task = tasks.find((one) => one.id === id);
      if (!task) throw new Refusal("There's no to-do with that id. List them first.");
      turn.abort.signal.throwIfAborted();
      if (turn.canDispatch?.() === false) return "Stopped before changing it.";
      const next = action === "change" ? { ...task, ...(title ? { title } : {}), ...(notes === undefined ? {} : { notes }),
        ...(due === undefined ? {} : due === null ? { due: null, due_all_day: false } : { due: instant(due, timeZone), due_all_day: BARE.test(String(due)) }) } : task;
      const told = (error: unknown): never => {
        if (!turn.abort.signal.aborted && !(error instanceof Refusal)) plans.failed?.("tasks", next, unknownOutcome(error), action === "done" ? "complete" : action === "reopen" ? "reopen" : "update");
        throw error;
      };
      if (action === "done" || action === "reopen") return done(await plans.tasks.complete(apps, run, task, action === "done", timeZone).catch(told), "tasks", next);
      return done(await plans.tasks.update(apps, run, next, timeZone).catch(told), "tasks", next);
    }),
  });
}

function agendaTool({ plans, turn, timeZone, guarded, done, shown, events }: Reader, readOnly: boolean, shared?: Events): Tool {
  /** An event's new times as the tool was given them: it keeps its length, or lasts an hour or a day when it changes kind. */
  const retimed = (event: { start: number; end: number; all_day?: boolean }, start?: string, end?: string) => {
    const allDay = start ? BARE.test(String(start)) : event.all_day === true;
    const begins = start ? instant(start, timeZone) : event.start;
    const ends = end ? allDay ? startOfDay(nextDay(String(end).slice(0, 10)), timeZone) : instant(end, timeZone)
      : allDay !== (event.all_day === true) ? (allDay ? startOfDay(nextDay(localDay(begins, timeZone)), timeZone) : begins + HOUR)
      : allDay ? startOfDay(nextDay(localDay(begins, timeZone), Math.round((event.end - event.start) / DAY)), timeZone) : begins + event.end - event.start;
    return { start: begins, end: ends, all_day: allDay };
  };
  return tool({
    name: "agenda",
    description: `What is on the person's calendars between two times, Remy's own and the connected ones together. list: the events.${readOnly ? "" : ` ${shared ? CHANGE_GUIDE : "change and delete: an event on Remy's own calendar, with its id from list. Use apps to change one on another calendar."} add_event adds one.`}`,
    parameters: object({
      action: change(readOnly, [...(shared ? ["open"] : []), "change", "delete"]), from: { ...WHEN, description: `${WHEN.description} Today when left off.` }, to: { ...WHEN, description: `${WHEN.description} The day of from when left off.` },
      ...(readOnly ? {} : { id: { type: "string" }, title: { type: "string" }, start: WHEN, end: WHEN, place: { type: "string" }, notes: { type: "string" } }), ...(shared ? CHANGE_FIELDS : {}),
    }, ["action"]),
    strict: false,
    execute: guarded<AgendaArgs>("agenda", async (args) => {
      const { action, from, to, id, title, start, end, place, notes } = args;
      if (action === "list" || readOnly) {
        const first = from ? instant(from, timeZone) : startOfDay(localDay(Date.now(), timeZone), timeZone);
        const last = !to ? startOfDay(nextDay(localDay(first, timeZone)), timeZone) : BARE.test(String(to)) ? startOfDay(nextDay(String(to)), timeZone) : instant(to, timeZone);
        const { calendars, events: found, missed } = await events(first, last);
        const names = new Map(calendars.map((calendar) => [calendar.id, calendar.source === REMY ? "Remy's own" : calendar.name]));
        return shown("events", found.map((event) => ({ id: event.id, title: event.title, start: local(event.start, timeZone, event.all_day), end: local(event.all_day ? event.end - 1 : event.end, timeZone, event.all_day),
          calendar: names.get(event.calendar), ...(event.place ? { place: event.place } : {}), ...(event.attendees?.length ? { with: event.attendees.filter(({ you }) => !you).slice(0, 10).map(({ name }) => name) } : {}),
          ...(event.notes ? { notes: event.notes.slice(0, 200) } : {}) })), [missed ? "One of their calendars couldn't be read, so some may be missing. Say so." : "",
          last - first > MAX_RANGE ? `This covers only the days before ${localDay(first + MAX_RANGE, timeZone)}. List from there for the rest.` : ""].filter(Boolean).join("\n"));
      }
      const event = plans.calendar.ownEvent(String(id ?? ""));
      if (event && shared && (action === "open" || args.repeat || args.add_guests?.length)) throw new Refusal("That's on Remy's own calendar, which has no guests or repeats. Only his Google Calendar does.");
      const his = !event && shared && await onHisGoogle(plans.calendar, await plans.cloud(true), String(id ?? ""));
      if (his && action === "open") {
        const { title, start, end, all_day, guests, everyone, says, repeat, scopes, odd, can, place, notes } = await openEvent(shared, his, timeZone);
        return untrusted("event", JSON.stringify({ title, start: local(start, timeZone, all_day), end: local(all_day ? end - 1 : end, timeZone, all_day), place, notes, guests, guests_on_any_date: everyone, can: can === "invite" ? "add guests" : can, repeats: says, repeat, dates: scopes, changed_later_dates: odd }));
      }
      if (his) {
        turn.abort.signal.throwIfAborted();
        return changeShared(shared, his, args, (now) => start || end ? retimed(now, start, end) : undefined, timeZone);
      }
      if (!event) throw new Refusal("That isn't on Remy's own calendar. Use apps for an event on another one.");
      if (turn.canDispatch?.() === false) return "Stopped before changing it.";
      if (action === "delete") {
        const gone = plans.calendar.remove(event, timeZone);
        if ("prompt" in gone) throw new Refusal("They added that event themselves, so only they can delete it, in Calendar.");
        return done(gone, "calendar", event);
      }
      const next = { ...event, ...retimed(event, start, end), ...(title ? { title } : {}), ...(place === undefined ? {} : { place }), ...(notes === undefined ? {} : { notes }) };
      return done(await plans.calendar.update([], undefined, next, timeZone), "calendar", next);
    }),
  });
}

/**
 * to_dos and agenda: what is on his lists and calendars, Remy's own and the connected ones, read together. They tick off and
 * change to-dos anywhere, but only events on Remy's own calendar: a change to any other goes through apps, which knows its guests.
 * `readOnly` leaves only the reading. `glance` leaves the titles and times of what is open and what is on until the end of tomorrow.
 */
export function planReads(plans: Plans, turn: Turn, readOnly = false, glance = false): Tool[] {
  const read = reader(plans, turn);
  if (glance) return glanceTools(read);
  const shared = readOnly ? undefined : plans.events;
  return [toDosTool(read, readOnly), agendaTool(read, readOnly, shared)];
}

/**
 * add_event and add_task: Remy's own calendar and list, or the person's connected calendar and task apps. Neither invites or tells anyone.
 * `mac` runs the Mac's own tools: with no calendar app connected, an event goes to the Mac's Calendar instead of Remy's (KAR-319).
 */
export function planTools(plans: Plans, turn: Turn, mac?: Direct): Tool[] {
  const { events: shared } = plans;
  const write = async (step: string, what: "calendar" | "tasks", { title, final }: { title?: unknown; final?: unknown }, made: (aim: <T extends Planned>(thing: T) => T) => Promise<ActivityItem | string>): Promise<string> => {
    let thing: Planned = { title };
    try {
      turn.abort.signal.throwIfAborted();
      turn.onTool?.(step, final === true);
      const item = await made((known) => { thing = known; return known; });
      if (typeof item === "string") return item;
      plans.changed(item, what, thing);
      turn.actions.push(`${step}: done`);
      if (final === true) turn.finalText = `${item.text}.`;
      return `${item.text}.`;
    } catch (error) {
      if (turn.abort.signal.aborted || asking(error)) throw error;
      turn.uncertain ||= unknownOutcome(error);
      if (!(error instanceof Refusal)) plans.failed?.(what, thing, unknownOutcome(error));
      console.error(JSON.stringify({ event: "plan_tool_failed", step, error: error instanceof Error ? error.name : "error" }));
      return error instanceof Refusal ? `Not done: ${error.message}` : "Failed: the app didn't take it.";
    }
  };
  return [
    tool({
      name: "add_event",
      description: turn.node.appOnly && !mac
        ? `Put an event on the person's connected Google or Outlook calendar, or else Remy's own calendar. ${shared ? ADD_GUIDE : "It never invites or notifies anyone."}`
        : "Put an event on the person's calendar: their connected Google or Outlook calendar, or else the Mac's Calendar (Remy's own calendar on a device without one). Use it for \"put X on my calendar\" unless they name the Mac's Calendar app or an iCloud calendar (then use calendar's add). It never invites or notifies anyone, and an event already there isn't added twice.",
      parameters: object({
        title: { type: "string" }, start: WHEN,
        end: { type: "string", description: "ISO 8601 with offset; leave it off for an hour. For a whole-day event, the last day (YYYY-MM-DD)." },
        place: { type: "string" }, notes: { type: "string" },
        calendar: { type: "string", description: "Only when the person names a calendar, such as \"work\"." },
        ...(shared ? ADD_FIELDS : {}), final: FINAL,
      }, ["title", "start"]),
      strict: false,
      execute: (args: AddEventArgs) => write("add_event", "calendar", args, async (aim) => {
        const allDay = BARE.test(String(args.start ?? ""));
        const start = instant(args.start, plans.timeZone);
        const end = allDay ? startOfDay(nextDay(String(args.end || args.start).slice(0, 10)), plans.timeZone) : args.end ? instant(args.end, plans.timeZone) : start + HOUR;
        const { apps, run, google } = await plans.cloud(true);
        const calendar = await plans.calendar.target(apps, run, String(args.calendar ?? ""), google);
        turn.abort.signal.throwIfAborted();
        if (mac && calendar === REMY && !args.calendar) {
          return mac("new_event", {
            title: args.title, start: seconds(start), end: seconds(end), ...(allDay ? { all_day: true } : {}),
            ...(args.place ? { place: args.place } : {}), ...(args.notes ? { notes: args.notes } : {}), final: args.final,
          }, `Adding ${args.title} to Calendar`);
        }
        if (shared && (args.repeat || args.guests?.length)) {
          if (!google?.writable || !calendar.startsWith(googleScope(google))) throw new Refusal("Only an event on his Google Calendar can have guests or repeat.");
          return addShared(shared, args, { calendar, title: String(args.title), start, end, ...(allDay ? { all_day: true } : {}), place: args.place, notes: args.notes }, plans.timeZone);
        }
        const event = aim({ calendar, title: args.title, start, end, ...(allDay ? { all_day: true } : {}), place: args.place, notes: args.notes });
        if (calendar === REMY && turn.canDispatch?.() === false) return "Stopped before adding the event.";
        return plans.calendar.create(apps, run, event, plans.timeZone, true, google);
      }),
    }),
    tool({
      name: "add_task",
      description: "Add a to-do to the person's task list: their connected Todoist, Google Tasks or Asana, or Remy's own list when none is connected. Use it for \"add X to my to-do list\" or \"put X on my tasks\"; a reminder that should alert them at a time stays with reminders.",
      parameters: object({
        title: { type: "string" }, due: WHEN, notes: { type: "string" },
        list: { type: "string", description: "Only when the person names a list, such as \"groceries\"." },
        final: FINAL,
      }, ["title"]),
      strict: false,
      execute: (args: AddTaskArgs) => write("add_task", "tasks", args, async (aim) => {
        const { apps, run } = await plans.cloud();
        const list = await plans.tasks.target(apps, run, String(args.list ?? ""));
        turn.abort.signal.throwIfAborted();
        const due = args.due ? { due: instant(args.due, plans.timeZone), ...(BARE.test(String(args.due)) ? { due_all_day: true } : {}) } : {};
        const task = aim({ list, title: args.title, notes: args.notes, ...due });
        if (list === REMY && turn.canDispatch?.() === false) return "Stopped before adding the task.";
        return plans.tasks.create(apps, run, task, plans.timeZone);
      }),
    }),
  ];
}
