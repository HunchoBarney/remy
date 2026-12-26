import { type ActivityItem, ComposioError, unknownOutcome } from "./apps.ts";
import { activity, type Attendee, type Calendar, type GoogleCalendarRoute, googleEvent, type GoogleRow as Row, googleScope, instant, list, localDay, nextDay, optional, proof, Refusal, SEARCH_PAGES, startOfDay, text, when } from "./calendar.ts";
import type { EventAsk, EventChange, EventDetails, Scope, Seen } from "./event-contract.ts";
import { feedFailure, googleCalendarPage, googleEventId } from "./feed.ts";
import { addDays, datesOf, daysBetween, firstDay, fits, movedTo, nthAt, readRule, type Repeat, repeatOf, sayRepeat, sayRule, WEEK, weekdayOf, writeRule } from "./repeats.ts";

/**
 * One event on his Google Calendar with its guests and how it repeats: reading it, saving a change and deleting it. Google emails
 * guests, so every write follows a fresh read that still matches what he saw, is sent once, and is read back.
 */

/** A Save or a Delete he pressed. `press` names the change, the same each time he tries it, so a new event is never added twice. */
export interface EventPress { calendar: string; event?: string; press: string; scope: Scope; tell: boolean; at: number; was?: Seen; change: EventChange }
export type Saved = { item: ActivityItem; half?: true };

type EventTime = NonNullable<Row["start"]>;
type Guest = Record<string, unknown>;
type Write = { method: "POST"; body: Row } | { method: "PATCH"; event_id: string; body: Row };
/** `date` is the day its series has it on and `day` the one it's on now. `apart` is every date changed or cancelled by itself, or undefined when Google's list couldn't show them all. */
interface Loaded { row: Row; master?: Row; zone: string; first: string; date: string; day: string; repeat?: Repeat; index: number; apart?: Row[]; odd: number; own: boolean; theirs: boolean }

/** Google never said whether a change landed, and reading it back didn't settle it. */
export class Unconfirmed extends Refusal {}

const CALLS = { read: 10_000, write: 20_000 };
/** All the calls of one Save end this long after it. */
const SAVE_MS = 55_000;
const GUESTS_AT_ONCE = 50;
/** The longest notes Google keeps. */
const NOTES = 8192;
const GONE = "That event has gone; refresh the calendar.";
const STUCK = "Remy can't move every date of that event to that day. Move this one, or change it in Google Calendar.";
const MISFIT = "That repeat doesn't fall on the event's own day. Pick another day, or another repeat.";
const EMAIL = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:".]{2,}$/;
const ANSWERS: Record<string, Attendee["status"]> = { accepted: "yes", declined: "no", tentative: "maybe", needsAction: "pending" };
const KEPT = ["summary", "description", "location", "colorId", "reminders", "transparency", "visibility", "attachments", "conferenceData", "extendedProperties", "source", "guestsCanInviteOthers", "guestsCanModify", "guestsCanSeeOtherGuests"];

const lower = (value: unknown) => String(value ?? "").trim().toLowerCase();
const people = (row: Row) => list(row.attendees).filter((one) => !one.resource);
const emails = (row: Row) => people(row).map((one) => lower(one.email)).filter(Boolean).sort();
/** The guests' addresses without his own or the organizer's, which Google may add by itself. */
const invited = (row: Row, by: Row = row) => { const own = new Set([lower(by.organizer?.email), ...people(by).filter((one) => one.self || one.organizer).map((one) => lower(one.email))]); return emails(row).filter((one) => !own.has(one)); };
const seriesOf = (id: string) => id.replace(/_\d{8}(T\d{6}Z)?$/, "");
const rule = (row?: Row) => (Array.isArray(row?.recurrence) ? row.recurrence.map(String) : []) as string[];
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const startOf = (time: EventTime | undefined, zone: string) => instant(time?.dateTime ?? time?.date, zone);
const clock = (at: number, zone: string) => new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "2-digit", minute: "2-digit", second: "2-digit" }).format(at);
/** A rule whatever order its parts are in, since Google may write them in its own. */
const parts = (lines: unknown) => (Array.isArray(lines) ? lines : []).map((one) => String(one).toUpperCase().replace(/^RRULE:/, "").split(";").filter((part) => part && !/^(WKST=MO|INTERVAL=1)$/.test(part)).sort().join(";"));

export const names = (guests: { name?: string; email?: string }[]): string => {
  const said = guests.map(({ name, email }) => name || email || "a guest");
  return said.length < 3 ? said.join(" and ") : said.length === 3 ? `${said[0]}, ${said[1]} and ${said[2]}` : `${said[0]}, ${said[1]} and ${said.length - 2} others`;
};

/** Google's own ids for the calendar and event a window names, both on the account `google` reaches. */
export function onGoogle(google: GoogleCalendarRoute | undefined, { calendar, event }: { calendar?: unknown; event?: unknown }): { calendar: string; event?: string } {
  const scope = google && googleScope(google);
  const id = scope && String(calendar ?? "").startsWith(scope) ? String(calendar).slice(scope.length) : "";
  if (!id) throw new Refusal("Remy can only change events on the Google Calendar account it uses. Refresh the calendar.");
  if (event === undefined) return { calendar: id };
  const from = [googleEventId(scope!, ""), googleEventId(scope!, "", id)].find((one) => String(event).startsWith(one));
  if (!from || String(event).length === from.length) throw new Refusal("That event isn't on that calendar.");
  return { calendar: id, event: String(event).slice(from.length) };
}

/** A Save or a Delete as the record of what was done names it, so trying again takes the first try's place. */
export const eventWrite = ({ type, id, calendar, event, press, change, was }: Exclude<EventAsk, { type: "event.open" }>) => ({
  type: type === "event.delete" ? "calendar.delete" : event ? "calendar.update" : "calendar.create", id,
  event: { calendar, press, ...(event ? { id: event } : {}), title: event ? was?.title : change?.title },
});

/** What a window or a tool sent, checked. */
export function eventPress(message: Record<string, unknown>, at: number): EventPress {
  const { calendar, event, press, scope = "one", tell, was, change } = message;
  if (typeof calendar !== "string" || !calendar || typeof press !== "string" || press.length < 8 || press.length > 200 || (event !== undefined && (typeof event !== "string" || !event))) throw new Refusal("Refresh the calendar first.");
  if (scope !== "one" && scope !== "following" && scope !== "all") throw new Refusal("Say whether that's for this event, this and following, or all of them.");
  if (typeof tell !== "boolean") throw new Refusal("Say whether to tell the guests.");
  const seen = was as Seen | undefined;
  if (event !== undefined && !(seen && typeof seen.title === "string" && Number.isFinite(seen.start) && Number.isFinite(seen.end) && Array.isArray(seen.guests) && (seen.everyone === undefined || Array.isArray(seen.everyone)))) throw new Refusal("Refresh the calendar first.");
  return { calendar, ...(event ? { event: event as string } : {}), press, scope, tell, at, ...(seen ? { was: seen } : {}), change: checkedChange(change) };
}

function checkedChange(value: unknown): EventChange {
  const given = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const title = given.title === undefined ? undefined : text(given.title, 200);
  if (given.title !== undefined && !title) throw new Refusal("An event needs a title.");
  const { start, end } = given as { start?: number; end?: number };
  if ((start === undefined) !== (end === undefined) || (start !== undefined && !(Number.isFinite(start) && Number.isFinite(end) && Math.abs(end!) < 8e15 && end! >= start))) throw new Refusal("An event needs a start, and an end after it.");
  const add = list(given.add).map(({ email, name }) => ({ email: String(email ?? "").trim(), ...optional({ name: text(name, 100) }) }));
  const bad = add.find(({ email }) => !EMAIL.test(email));
  if (bad) throw new Refusal(bad.email ? `"${bad.email}" isn't an email address.` : "A guest needs an email address.");
  if (add.length > GUESTS_AT_ONCE) throw new Refusal(`Add up to ${GUESTS_AT_ONCE} guests at a time.`);
  const repeat = given.repeat === undefined || given.repeat === null ? given.repeat as undefined | null : repeatOf(given.repeat);
  if (given.repeat && !repeat) throw new Refusal("Remy can't make an event repeat that way.");
  const remove = Array.isArray(given.remove) ? given.remove.map(lower).filter(Boolean) : [];
  return {
    ...(title ? { title } : {}), ...(start === undefined ? {} : { start, end, all_day: given.all_day === true }),
    ...(typeof given.place === "string" ? { place: given.place.trim().slice(0, 500) } : {}), ...(typeof given.notes === "string" ? { notes: given.notes.trim().slice(0, NOTES) } : {}),
    ...(add.length ? { add } : {}), ...(remove.length ? { remove } : {}), ...(repeat === undefined ? {} : { repeat }),
  };
}

/** A repeat he chose as Google's lines, refused when it would stop before its first date. */
const lines = (repeat: Repeat, from: string, endOf?: (day: string) => number) => {
  if (repeat.until && repeat.until < from) throw new Refusal("That repeat ends before the event does. Pick a later end.");
  return writeRule(repeat, from, endOf);
};

/** Whether Google said there is no such event, rather than that it couldn't say. */
const absent = (error: unknown) => error instanceof ComposioError && (error.status === 404 || error.status === 410 || (error.status < 500 && /\b(404|410)\b|not found|has been deleted/i.test(error.message)));

export class EventEdits {
  private readonly saving = new Set<string>();
  constructor(private readonly calendar: Calendar) {}

  private calls(google: GoogleCalendarRoute, calendar: string, at: number, timeZone: string) {
    const within = (ms: number) => AbortSignal.timeout(Math.max(0, Math.min(ms, at + SAVE_MS - this.calendar.now())));
    /** The event as Google has it; undefined when it's gone. */
    const get = async (id: string): Promise<Row | undefined> => {
      const data = await google.run("GOOGLECALENDAR_EVENTS_GET", { calendar_id: calendar, event_id: id }, within(CALLS.read)).catch((error) => { if (absent(error)) return { status: "cancelled" }; throw error; }) as Row & { response_data?: Row };
      const row = data?.response_data ?? data;
      if (row?.status !== "cancelled" && row?.id !== id) throw new Error("Google Calendar didn't return that event.");
      return row.status === "cancelled" ? undefined : row;
    };
    /** The series and every date of it that was changed or cancelled by itself, or undefined when the list was cut short. */
    const series = async (uid: string): Promise<Row[] | undefined> => {
      const rows: Row[] = [];
      let pageToken: string | undefined;
      for (let read = 0; read < SEARCH_PAGES; read++) {
        const page = googleCalendarPage(await google.run("GOOGLECALENDAR_EVENTS_LIST", { calendarId: calendar, iCalUID: uid, showDeleted: true, singleEvents: false, maxResults: 250, ...(pageToken ? { pageToken } : {}) }, within(CALLS.read)));
        rows.push(...page.rows);
        if (page.malformed) return undefined;
        if (!page.cursor) return rows;
        pageToken = page.cursor;
      }
      return undefined;
    };
    /** Sends the changes once. True when Google answered, whatever it said: the read after it shows what landed. */
    const write = async (tell: boolean, operations: (Write | { method: "DELETE"; event_id: string })[]): Promise<boolean> => {
      const query_params = { sendUpdates: tell ? "all" : "none", conferenceDataVersion: 1, supportsAttachments: true };
      try {
        await google.run("GOOGLECALENDAR_BATCH_EVENTS", { operations: operations.map((one, n) => ({ op_id: `op${n + 1}`, calendar_id: calendar, query_params, ...one })) }, within(CALLS.write));
        return true;
      } catch (error) {
        console.error(JSON.stringify({ event: "event_write_failed", ...feedFailure(error) }));
        if (unknownOutcome(error)) return false;
        if (error instanceof ComposioError && error.status !== 409) throw new Refusal(error.status === 403 ? "Google Calendar doesn't let you change that event." : "Google Calendar didn't take that, so nothing was changed.");
        if (error instanceof ComposioError) return true;
        throw error;
      }
    };
    const load = async (id: string): Promise<Loaded | undefined> => {
      const row = await get(id);
      if (!row) return undefined;
      const theirs = !!row.organizer && row.organizer.self !== true, own = !theirs || row.guestsCanModify === true;
      const rows = row.recurringEventId || row.recurrence?.length ? await series(String(row.iCalUID ?? "")) : undefined;
      const master = row.recurringEventId ? rows?.find((one) => one.id === row.recurringEventId && one.recurrence) ?? await get(String(row.recurringEventId)) : row.recurrence?.length ? row : undefined;
      const from = master ?? row;
      const zone = String(from.start?.timeZone || timeZone);
      const dayOf = (time: EventTime | undefined) => time?.date ? String(time.date) : localDay(startOf(time, zone), zone);
      const first = dayOf(from.start), date = dayOf(row.originalStartTime ?? row.start);
      // A rule kept in a zone where its dates fall on other days than his would be shown, and changed, a day off.
      const his = [from.start, row.originalStartTime ?? row.start].every((time) => time?.date || localDay(startOf(time, zone), timeZone) === dayOf(time));
      const repeat = his ? readRule(master?.recurrence, first, (at) => localDay(at, zone)) : undefined;
      const index = repeat ? datesOf(repeat, first, date).indexOf(date) : -1;
      const apart = rows?.some((one) => one.id === master?.id) ? rows.filter((one) => one.recurringEventId === master!.id) : undefined;
      return { row, master, zone, first, date, day: dayOf(row.start), repeat, index, own, theirs, apart, odd: (apart ?? []).filter((one) => dayOf(one.originalStartTime ?? one.start) >= date).length };
    };
    return { get, write, load, series };
  }

  /**
   * Which dates of a series he may change or delete with one press: only one when it isn't sure who is on the others. Splitting one that
   * has dates of its own from here on would undo those, and splitting someone else's would make him the organizer of half of it.
   */
  private scopes({ master, repeat, index, apart, odd, theirs }: Loaded): EventDetails["scopes"] {
    if (!master) return undefined;
    if (!apart) return { change: ["one"], delete: ["one"] };
    const split = !theirs && repeat !== undefined && index > 0;
    return { change: ["one", ...(split && !odd ? ["following" as const] : []), "all"], delete: ["one", ...(split ? ["following" as const] : []), "all"] };
  }

  /** Everyone but him on a series or on any date of it: who Google may email about more than one date. */
  private everyone({ master, apart = [] }: Loaded): Guest[] {
    const all = [master!, ...apart.filter((one) => one.status !== "cancelled")].flatMap(people).filter((one) => !one.self);
    return all.filter((one, n) => !one.email || all.findIndex((other) => lower(other.email) === lower(one.email)) === n);
  }

  async details(google: GoogleCalendarRoute, calendar: string, id: string, timeZone: string): Promise<EventDetails> {
    const found = await this.calls(google, calendar, this.calendar.now(), timeZone).load(id).catch((error) => {
      console.error(JSON.stringify({ event: "event_read_failed", ...feedFailure(error) }));
      throw new Refusal("Couldn't check that event in Google Calendar. Try again.");
    });
    if (!found) throw new Refusal(GONE);
    const { row, master, repeat, first, odd, apart, date, day, theirs, zone } = found;
    const { title, start, end, all_day, place } = googleEvent(row, timeZone);
    // On his clock too: a date moved past his midnight can still be on its own day where the series is kept.
    const his = (time: EventTime) => time.date ? String(time.date) : localDay(startOf(time, zone), timeZone), was = his(row.originalStartTime ?? row.start!);
    const guest = (one: Guest) => ({ name: String(one.displayName || one.email || "Guest"), ...optional({ email: text(one.email), status: ANSWERS[String(one.responseStatus)] }), ...(one.organizer ? { organizer: true } : {}), ...(one.self ? { you: true } : {}) });
    return {
      title, start, end, ...(all_day ? { all_day } : {}), ...optional({ place, notes: text(row.description, NOTES) }), can: this.can(google, found), guests: people(row).map(guest),
      ...(theirs ? { theirs } : {}), ...(row.attendeesOmitted || master?.attendeesOmitted ? { unlisted: true } : {}),
      ...(master ? {
        rule: rule(master), ...(repeat ? { repeat } : {}), says: repeat ? sayRepeat(repeat, first) : sayRule(master.recurrence), scopes: this.scopes(found),
        everyone: this.everyone(found).map(guest), ...(odd ? { odd } : {}), ...(apart?.length ? { apart: apart.length } : {}), ...(day === date && his(row.start!) === was ? {} : { day: was }),
      } : {}),
    };
  }

  private can(google: GoogleCalendarRoute, { row, master, own }: Loaded): EventDetails["can"] {
    if (!google.writable || row.locked || row.attendeesOmitted || master?.attendeesOmitted || (row.eventType ?? "default") !== "default") return "nothing";
    return own ? "change" : row.guestsCanInviteOthers !== false && people(row).some((one) => one.self) ? "invite" : "nothing";
  }

  /** Runs one change to an event at a time: a second press while the first is on its way is refused. */
  private async once<T>(id: string, work: () => Promise<T>): Promise<T> {
    const series = seriesOf(id);
    if (this.saving.has(series)) throw new Refusal("That event is already being saved.");
    this.saving.add(series);
    try { return await work(); } finally { this.saving.delete(series); }
  }

  /** The event he pressed Save or Delete on, once it's sure to still be what he saw. */
  private async pressed({ load }: ReturnType<EventEdits["calls"]>, press: EventPress, timeZone: string, verb: string): Promise<Loaded | undefined> {
    const found = await load(press.event!).catch((error) => {
      console.error(JSON.stringify({ event: "event_read_failed", ...feedFailure(error) }));
      throw new Refusal(`Couldn't check that event in Google Calendar, so nothing was ${verb}. Try again.`);
    });
    if (!found) return undefined;
    const now = googleEvent(found.row, timeZone), { title, start, end, all_day, guests, rule: lines, everyone = [] } = press.was!;
    if (now.title !== title || now.start !== start || now.end !== end || Boolean(now.all_day) !== Boolean(all_day) || !same(emails(found.row), guests.map(lower).sort()) || !same(rule(found.master), lines ?? [])
      || (found.master && press.scope !== "one" && !same(emails({ attendees: this.everyone(found) }), everyone.map(lower).sort()))) {
      throw new Refusal(`That event has changed since you opened it, so nothing was ${verb}. Check it, then try again.`);
    }
    return found;
  }

  /** Saves a change to an event, or adds a new one. `stopped` is asked just before anything is sent. */
  async save(google: GoogleCalendarRoute, press: EventPress, timeZone: string, stopped: () => boolean): Promise<Saved> {
    if (!google.writable) throw new Refusal("Refresh the calendar first.");
    if (!press.event) return this.once(press.press, () => this.add(google, press, timeZone, stopped));
    return this.once(press.event, async () => {
      const calls = this.calls(google, press.calendar, press.at, timeZone);
      const found = await this.pressed(calls, press, timeZone, "saved");
      if (!found) {
        // The new dates are there and the old one isn't: an earlier press finished though its answer was lost.
        const made = press.scope === "following" ? await calls.get(await this.newId(press.press)).catch(() => undefined) : undefined;
        if (made) return this.done(press, made, timeZone);
        throw new Refusal(GONE);
      }
      const { change, tell } = press;
      const can = this.can(google, found);
      const { add, remove, ...rest } = change;
      if (can === "nothing" || (can === "invite" && (remove || Object.keys(rest).length))) throw new Refusal(can === "invite" ? "Only its organizer can change that event. You can still add guests." : "Remy can't change that event.");
      if (!add && !remove && !Object.keys(rest).length) throw new Refusal("There's nothing to save.");
      const { master, repeat, index } = found;
      // From its first date on, a series is all of it. Turned off partway, Google would keep only the very first date, so the one he opened is kept instead.
      const scope = !master ? "one" : press.scope === "following" && index === 0 ? "all" : press.scope === "all" && change.repeat === null && index !== 0 ? "following" : press.scope;
      if (master && !this.scopes(found)!.change.includes(scope) && !(change.repeat === null && scope === "following" && this.scopes(found)!.delete.includes(scope))) throw new Refusal(found.apart ? "Remy can't change this and the following events of that one. Change this event or all of them." : "Google Calendar didn't show every date of that event, so Remy can only change this one.");
      if (master && change.repeat !== undefined && (scope === "one" || !repeat)) throw new Refusal(repeat ? "How it repeats changes for this and the following events, or for all of them." : "Remy can't change how that event repeats. Change it in Google Calendar.");
      if (stopped()) throw new Refusal("Stopped before saving the event.");
      if (scope === "following") return this.split(calls, found, press, timeZone);
      const target = scope === "all" ? master! : found.row;
      const body = this.patch(found, change, scope === "all", timeZone);
      await this.send(calls, tell, { method: "PATCH", event_id: String(target.id), body }, String(target.id), target);
      const missed = scope === "all" && (add || remove) ? await this.follow(calls, String(target.iCalUID ?? ""), String(target.id), change, tell).catch(() => true) : false;
      return this.done(press, { ...target, ...body }, timeZone, missed ? "Some dates that were changed on their own kept their old guests" : undefined);
    });
  }

  /** What to send for a change to one event, or to all of a series: only what he changed. */
  private patch({ row, master, zone, first, date, repeat, index }: Loaded, change: EventChange, all: boolean, timeZone: string): Row {
    const base = all ? master! : row;
    const body: Row = { ...(change.title === undefined ? {} : { summary: change.title }), ...(change.place === undefined ? {} : { location: change.place }), ...(change.notes === undefined ? {} : { description: change.notes }), ...this.guests(base, change) };
    const makes = change.repeat === undefined ? undefined : change.repeat;
    if (change.start === undefined && !makes) return makes === null ? { ...body, recurrence: [] } : body;
    // Without a new time, all of a series keeps its own, whatever the date he opened was moved to.
    const held = all && change.start === undefined, wasDay = Boolean(base.start?.date), day = change.start === undefined ? wasDay : change.all_day === true;
    const start = change.start ?? startOf(held ? row.originalStartTime ?? row.start : row.start, timeZone);
    const end = change.end ?? start + startOf(base.end, timeZone) - startOf(base.start, timeZone);
    const at = this.zoneFor(start, day, Boolean(makes), zone, timeZone), on = localDay(start, at);
    // Its days as the clock it's written on has them, which can differ from the event's own when that changes.
    const dayAt = (time: EventTime) => time.date ? String(time.date) : localDay(startOf(time, zone), at);
    const head = dayAt(base.start!), own = dayAt(row.originalStartTime ?? row.start!), now = dayAt(row.start!);
    const moved = all && !held ? daysBetween(now, on) : 0;
    const away = (time: EventTime, there: string) => !time.date && localDay(startOf(time, zone), timeZone) !== there;
    if (all && !makes && !repeat && (moved || wasDay !== day) && (away(base.start!, first) || away(row.originalStartTime ?? row.start!, date))) throw new Refusal("That event is kept on another time zone's clock, so Remy can't move every date of it. Change this one, or change it in Google Calendar.");
    if (moved && now !== own) throw new Refusal("That date was moved on its own, so it can't move the others. Open another date to move them all.");
    if (moved && !makes && !repeat) throw new Refusal("Remy can't move every date of that event to another day. Move this one, or change it in Google Calendar.");
    let next = makes ?? (all ? moved ? movedTo(repeat!, date, on) : repeat : undefined), from = on;
    // A repeat he picks can start on another day than this one, and then every date only goes as far as the first day it falls on.
    const goal = !all ? on : makes && (!moved || addDays(own, moved) === firstDay(makes, own)) ? firstDay(makes, own) : addDays(own, moved);
    if (all) from = !moved || (makes && goal === firstDay(makes, own)) || (next?.days && next.days.length > 1 && weekdayOf(head) !== weekdayOf(own)) ? head : addDays(head, moved);
    if (next) from = firstDay(next, from);
    // The first date can be another of its month's weekdays than the one he sees it move to.
    if (next && !makes && moved && !fits(next, from)) throw new Refusal(STUCK);
    if (makes && !(fits(makes, from) && (!all || datesOf(makes, from, goal).includes(goal)))) throw new Refusal(all ? "That repeat doesn't fit the first of these events. Open the first one to change it for all of them." : MISFIT);
    if (moved && !makes && !this.shifts(repeat!, next!, { first, date, from, on, index })) throw new Refusal(STUCK);
    return { ...body, ...this.times(from, start, end, day, at, wasDay !== day), ...(next && (makes || moved || wasDay !== day) ? { recurrence: lines(next, from, day ? undefined : (one) => startOfDay(nextDay(one), at) - 1000) } : makes === null ? { recurrence: [] } : {}) };
  }

  /** The clock to write a time on: the event's own, unless a repeat he picks would fall on other days there. A whole day has none, and is read on his. */
  private zoneFor(start: number, day: boolean, makes: boolean, zone: string, timeZone: string): string {
    return day || (makes && localDay(start, zone) !== localDay(start, timeZone)) ? timeZone : zone;
  }

  /** Whether a series still has all its dates once the one on `date` is on `on`, with only those on that day of the week moved. */
  private shifts(was: Repeat, now: Repeat, { first, date, from, on, index }: { first: string; date: string; from: string; on: string; index: number }): boolean {
    const open = (repeat: Repeat) => ({ ...repeat, until: undefined, count: undefined }), by = daysBetween(date, on);
    // Far enough past both for a repeat every few weeks to come round twice.
    const to = addDays(by < 0 ? date : on, 14 * (was.interval ?? 1) + 7);
    const dates = datesOf(open(now), from, to);
    if (was.every !== "week") return dates[0] === from && dates[index] === on;
    const moved = datesOf(open(was), first, addDays(to, Math.abs(by))).map((one) => weekdayOf(one) === weekdayOf(date) ? addDays(one, by) : one);
    return same(dates, moved.filter((one) => one <= to).sort());
  }

  /** Google's start and end for an event as long as `start` to `end`, at that time of day, on the day `from`. */
  private times(from: string, start: number, end: number, day: boolean, zone: string, swap: boolean): Row {
    if (day) {
      const length = Math.max(1, daysBetween(localDay(start, zone), localDay(Math.max(end - 1, start), zone)) + 1);
      const none = swap ? { dateTime: null, timeZone: null } : {};
      return { start: { date: from, ...none }, end: { date: addDays(from, length), ...none } };
    }
    const at = localDay(start, zone) === from ? start : instant(`${from}T${clock(start, zone)}`, zone), none = swap ? { date: null } : {};
    return { start: { dateTime: new Date(at).toISOString(), timeZone: zone, ...none }, end: { dateTime: new Date(at + end - start).toISOString(), timeZone: zone, ...none } };
  }

  /** The whole guest list as Google takes it, each with the answer they gave, or nothing when he didn't change it. */
  private guests(base: Row, { add = [], remove = [] }: EventChange): { attendees?: Guest[] } {
    const now = list(base.attendees), there = new Set(now.map((one) => lower(one.email)));
    const kept = now.filter((one) => one.self || one.organizer || one.resource || !remove.includes(lower(one.email)));
    const fresh = add.filter(({ email }, n) => !there.has(lower(email)) && add.findIndex((one) => lower(one.email) === lower(email)) === n);
    if (kept.length === now.length && !fresh.length) return {};
    const mine = lower(base.organizer?.email);
    const him = !now.length && base.organizer?.self !== false && mine && !mine.endsWith("calendar.google.com") ? [{ email: mine, responseStatus: "accepted" }] : [];
    const all = [...him, ...kept.map(({ email, displayName, optional: maybe, resource, responseStatus, comment, additionalGuests }) => optional({ email, displayName, optional: maybe, resource, responseStatus, comment, additionalGuests })),
      ...fresh.filter(({ email }) => lower(email) !== mine).map(({ email, name }) => ({ email, ...optional({ displayName: name }), responseStatus: "needsAction" }))];
    return { attendees: all.length === 1 && !fresh.length && kept[0]?.self ? [] : all };
  }

  /** Whether the event now reads as `body` asked. Notes aren't compared: Google cleans their markup. Nor is he or the organizer, whom Google may add. */
  private landed(row: Row, body: Row): boolean {
    const at = (time: EventTime) => time.dateTime ? Date.parse(time.dateTime) : time.date;
    return (body.summary === undefined || String(row.summary ?? "").trim() === body.summary) && (body.location === undefined || String(row.location ?? "") === body.location)
      && (!body.start || (at(row.start ?? {}) === at(body.start) && at(row.end ?? {}) === at(body.end!)))
      && (!body.recurrence || same(parts(row.recurrence), parts(body.recurrence))) && (!body.attendees || same(invited(row), invited(body, row)));
  }

  /** Sends one change and reads it back. Nothing is sent again: an answer that never came is settled by that read, or he is told. */
  private async send({ get, write }: ReturnType<EventEdits["calls"]>, tell: boolean, operation: Write, id: string, before?: Row): Promise<Row> {
    const answered = await write(tell, [operation]);
    const row = await get(id).catch((error) => {
      console.error(JSON.stringify({ event: "event_reread_failed", ...feedFailure(error) }));
      throw new Unconfirmed("Couldn't confirm that with Google Calendar. Check the event before you save it again.");
    });
    if (row && this.landed(row, operation.body)) return row;
    const untouched = answered && (row === undefined ? !before : before?.etag !== undefined && row.etag === before.etag);
    throw untouched ? new Refusal("Google Calendar didn't take that, so nothing was changed.") : new Unconfirmed("Couldn't confirm that with Google Calendar. Check the event before you save it again.");
  }

  /** The dates of a series with their own guest list get the same guests added or removed. True when any still doesn't have them. */
  private async follow({ series, write }: ReturnType<EventEdits["calls"]>, uid: string, id: string, change: EventChange, tell: boolean): Promise<boolean> {
    const behind = async () => {
      const rows = await series(uid);
      if (!rows) throw new Error("Google Calendar's list was cut short.");
      return rows.filter((one) => one.recurringEventId === id && one.status !== "cancelled" && list(one.attendees).length && startOf(one.end, "UTC") > this.calendar.now())
        .map((one) => ({ one, body: this.guests(one, change) })).filter(({ body }) => body.attendees);
    };
    const late = await behind();
    if (!late.length) return false;
    await write(tell, late.map(({ one, body }) => ({ method: "PATCH", event_id: String(one.id), body })));
    return (await behind()).length > 0;
  }

  private async newId(press: string): Promise<string> {
    // Google takes the letters a to v and digits.
    return [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(press)))].map((byte) => byte.toString(16).padStart(2, "0")).join("").slice(0, 40);
  }

  /** Puts a new event under an id of Remy's own, so trying again finds the first one rather than adding another. */
  private async put(calls: ReturnType<EventEdits["calls"]>, press: EventPress, body: Row, timeZone: string): Promise<Row> {
    const id = await this.newId(press.press);
    const there = await calls.get(id).catch((error) => {
      console.error(JSON.stringify({ event: "event_read_failed", ...feedFailure(error) }));
      throw new Refusal("Couldn't reach Google Calendar, so nothing was added. Try again.");
    });
    if (!there) return this.send(calls, press.tell, { method: "POST", body: { id, ...body } }, id);
    // An earlier press landed though its answer was lost.
    const whole: Row = { location: "", description: "", recurrence: [], attendees: [], ...body }, bare = { date: null, dateTime: null, timeZone: null };
    if (this.landed(there, whole)) return there;
    // He has changed something since. What he adds now may be another event altogether, so the first one is never written over.
    if (!press.event) {
      const { title, start, all_day } = googleEvent(there, timeZone);
      throw new Refusal(`Your last try did add "${title}" on ${when(start, timeZone, all_day, this.calendar.now())}, so nothing more was added. Change that one in your calendar, or cancel this and start again.`);
    }
    const answers = new Map(list(there.attendees).map((one) => [lower(one.email), one]));
    return this.send(calls, press.tell, { method: "PATCH", event_id: id, body: { ...whole, start: { ...bare, ...body.start }, end: { ...bare, ...body.end }, attendees: list(whole.attendees).map((one) => answers.get(lower(one.email)) ?? one) } }, id, there);
  }

  private async add(google: GoogleCalendarRoute, press: EventPress, timeZone: string, stopped: () => boolean): Promise<Saved> {
    const { title, start, end, all_day = false, place, notes, add = [], repeat } = press.change;
    if (!title || start === undefined || end === undefined) throw new Refusal(title ? "An event needs a start, and an end after it." : "An event needs a title.");
    const calls = this.calls(google, press.calendar, press.at, timeZone);
    let from = localDay(start, timeZone);
    if (repeat) from = firstDay(repeat, from);
    if (repeat && !fits(repeat, from)) throw new Refusal(MISFIT);
    const body: Row = {
      summary: title, ...optional({ location: place, description: notes }), ...this.times(from, start, end, all_day, timeZone, false),
      ...(add.length ? { attendees: add.map(({ email, name }) => ({ email, ...optional({ displayName: name }), responseStatus: "needsAction" })) } : {}),
      ...(repeat ? { recurrence: lines(repeat, from, all_day ? undefined : (one) => startOfDay(nextDay(one), timeZone) - 1000) } : {}),
    };
    if (stopped()) throw new Refusal("Stopped before adding the event.");
    const row = await this.put(calls, press, body, timeZone);
    return this.done(press, row, timeZone, undefined, "Added");
  }

  /**
   * This date and the ones after it, changed: a new series from here, then the old one ended the day before. The new one goes
   * first, so if Google fails in between he has dates twice, never lost ones, and saving again only ends the old one.
   */
  private async split(calls: ReturnType<EventEdits["calls"]>, found: Loaded, press: EventPress, timeZone: string): Promise<Saved> {
    const { row, master, repeat, zone, first, date, index } = found, { change, tell } = press;
    const ended = (until: string) => ({ recurrence: writeRule({ ...repeat!, count: undefined, until }, first, master!.start?.date ? undefined : (one) => startOfDay(nextDay(one), zone) - 1000) });
    const end = (until: string) => this.send(calls, tell, { method: "PATCH", event_id: String(master!.id), body: ended(until) }, String(master!.id), master);
    const before = datesOf(repeat!, first, date)[index - 1];
    const { repeat: next, ...rest } = change;
    if (next === null && !Object.keys(rest).length) {
      await end(date);
      return this.done(press, row, timeZone, undefined, "Stopped repeating");
    }
    const day = change.start === undefined ? Boolean(row.start?.date) : change.all_day === true;
    const start = change.start ?? startOf(row.start, timeZone), finish = change.end ?? startOf(row.end, timeZone);
    const at = this.zoneFor(start, day, Boolean(next), zone, timeZone);
    let from = localDay(start, at);
    const { count, days = [], ...endless } = repeat!;
    const goes: Repeat | undefined = next === null ? undefined : next ?? { ...movedTo({ ...endless, ...(days.length ? { days } : {}) }, date, from), ...(count ? { count: count - index } : {}) };
    if (goes) from = firstDay(goes, from);
    if (next && !fits(next, from)) throw new Refusal(MISFIT);
    const on = localDay(start, at);
    if (next === undefined && on !== date && !this.shifts(repeat!, goes!, { first: date, date, from, on, index: 0 })) throw new Refusal("Remy can't move those dates to that day. Move this one, or change it in Google Calendar.");
    const base = next === null ? row : master!;
    const body: Row = {
      ...Object.fromEntries(KEPT.flatMap((key) => base[key] === undefined ? [] : [[key, base[key]]])),
      ...(change.title === undefined ? {} : { summary: change.title }), ...(change.place === undefined ? {} : { location: change.place }), ...(change.notes === undefined ? {} : { description: change.notes }),
      ...(list(base.attendees).length ? { attendees: list(base.attendees) } : {}), ...this.guests(base, change),
      ...this.times(from, start, finish, day, at, false), ...(goes ? { recurrence: lines(goes, from, day ? undefined : (one) => startOfDay(nextDay(one), at) - 1000) } : {}),
    };
    const made = await this.put(calls, press, body, timeZone);
    try {
      await end(before);
    } catch (error) {
      console.error(JSON.stringify({ event: "event_split_half", ...feedFailure(error) }));
      return { ...this.done(press, made, timeZone, "the old ones may still be there too. Save again to finish"), half: true };
    }
    return this.done(press, made, timeZone);
  }

  /** Deletes one date, this and the later ones, or the whole series. One date or a whole series already gone counts as deleted. */
  async remove(google: GoogleCalendarRoute, press: EventPress, timeZone: string, stopped: () => boolean): Promise<Saved> {
    if (!google.writable || !press.event) throw new Refusal("Refresh the calendar first.");
    return this.once(press.event, async () => {
      const calls = this.calls(google, press.calendar, press.at, timeZone);
      const found = await this.pressed(calls, press, timeZone, "deleted");
      if (!found) {
        const series = seriesOf(press.event!), { title, start, all_day } = press.was!;
        if (press.scope === "following" || (press.scope === "all" && series !== press.event && await calls.get(series).then(Boolean, () => true))) throw new Refusal(GONE);
        return this.done(press, { summary: title, start: all_day ? { date: localDay(start, timeZone) } : { dateTime: new Date(start).toISOString() } }, timeZone, undefined, "Deleted");
      }
      const { row, master, repeat, first, date, index, zone } = found;
      const scope = !master ? "one" : press.scope === "following" && index === 0 ? "all" : press.scope;
      if (master && !this.scopes(found)!.delete.includes(scope)) throw new Refusal(found.apart ? "Remy can't delete this and the following events of that one. Delete this event or all of them." : "Google Calendar didn't show every date of that event, so Remy can only delete this one.");
      if (stopped()) throw new Refusal("Stopped before deleting the event.");
      if (scope === "following") {
        const until = datesOf(repeat!, first, date)[index - 1];
        await this.send(calls, press.tell, { method: "PATCH", event_id: String(master!.id), body: { recurrence: writeRule({ ...repeat!, count: undefined, until }, first, master!.start?.date ? undefined : (one) => startOfDay(nextDay(one), zone) - 1000) } }, String(master!.id), master);
      } else {
        const id = String(scope === "all" ? master!.id : row.id);
        const answered = await calls.write(press.tell, [{ method: "DELETE", event_id: id }]);
        const there = await calls.get(id).then(Boolean, () => undefined);
        if (there === undefined || (there && !answered)) throw new Unconfirmed("Couldn't confirm that with Google Calendar. Check the event before you delete it again.");
        if (there) throw new Refusal("Google Calendar didn't delete that event.");
      }
      return this.done(press, row, timeZone, undefined, "Deleted");
    });
  }

  private done({ scope, event }: EventPress, row: Row, timeZone: string, but?: string, did = "Updated"): Saved {
    const { title, start, all_day } = googleEvent(row, timeZone);
    const repeats = Boolean(row.recurrence?.length);
    console.log(JSON.stringify({ event: "calendar_write", app: "googlecalendar", op: did === "Added" ? "create" : did === "Deleted" ? "delete" : "update", scope }));
    const on = when(start, timeZone, all_day, this.calendar.now());
    const what = did === "Added" ? `"${title}" to your calendar ${repeats ? "from" : "for"} ${on}` : did === "Stopped repeating" ? `"${title}" after ${on}`
      : event && scope === "all" ? `every "${title}"` : scope === "following" ? `"${title}" from ${on} on` : `"${title}"${did === "Deleted" ? ` on ${on}` : ""}`;
    return { item: activity({ app: "googlecalendar", text: `${did} ${what}${but ? `. ${but.replace(/^./, (letter) => letter.toUpperCase())}` : ""}`, undoable: false, ...(did === "Deleted" ? {} : proof(row.htmlLink)), verified: true }) };
  }
}
