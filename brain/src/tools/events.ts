import { type Calendar, type GoogleCalendarRoute, googleScope, localDay, nextDay, Refusal, startOfDay, when } from "../calendar.ts";
import type { Ask } from "../core/agents.ts";
import type { EventChange, EventDetails, EventGuest, Guest, Scope, Seen } from "../event-contract.ts";
import { type EventEdits, onGoogle } from "../event-edit.ts";
import { googleEventId } from "../feed.ts";
import { firstDay, fits, type Repeat, repeatOf, sayRepeat, WEEK } from "../repeats.ts";

/** An action that waits for his yes: one event of his Google Calendar, exactly as his card shows it. */
export const REMY_EVENT = "REMY_EVENT";
/** `calendar` and `event` are the window's ids, which name the account, so a yes never lands on another one. */
export interface EventEdit { calendar: string; event?: string; title: string; press: string; scope: Scope; tell: boolean; was?: Seen; change: EventChange; gone?: true }

/** What Remy's tools need to change events on his Google Calendar with their guests and repeats. */
export interface Events {
  edits: EventEdits;
  save(edit: EventEdit): Promise<{ ok: boolean; text: string; unsure?: boolean }>;
  ask(ask: Ask): never;
  /** The run it is for: the same change asked for twice in one run is the same press. */
  run: string;
  /** Whether a change to an event only he is on can go without his yes. */
  quiet: boolean;
}

/** What add_event and agenda take for these events; the model may send anything, so each is checked where it's used. */
interface Asked { action?: string; dates?: Scope; title?: unknown; place?: unknown; notes?: unknown; guests?: unknown; add_guests?: unknown; remove_guests?: unknown; repeat?: unknown; email_guests?: unknown }

const GUEST = { type: "object", properties: { email: { type: "string" }, name: { type: "string" } }, required: ["email"], additionalProperties: false };
const REPEAT = {
  type: ["object", "null"], description: "How often it happens. days: weekly only. nth: monthly on that weekday of the month, 1 to 4 or -1 for the last, instead of the same date. Set until (the last day) or count, never both; neither repeats for good.",
  properties: { every: { type: "string", enum: ["day", "week", "month", "year"] }, interval: { type: "integer", description: "2 for every other." }, days: { type: "array", items: { type: "string", enum: WEEK } }, nth: { type: "integer" }, until: { type: "string", description: "YYYY-MM-DD." }, count: { type: "integer" } },
  required: ["every"], additionalProperties: false,
};
const EMAILS = { type: "boolean", description: "Whether Google Calendar emails the guests; true unless he says not to." };
export const ADD_FIELDS = { guests: { type: "array", items: GUEST, description: "People to invite, by an address he gave or you found. Never guess one." }, repeat: REPEAT, email_guests: EMAILS };
export const CHANGE_FIELDS = {
  add_guests: ADD_FIELDS.guests, remove_guests: { type: "array", items: { type: "string" }, description: "Addresses, as open shows them." }, repeat: { ...REPEAT, description: `${REPEAT.description} null stops it repeating.` },
  dates: { type: "string", enum: ["one", "following", "all"], description: "For a repeating event: only this date, this and the later ones, or all of them. Ask him when it isn't clear." }, email_guests: EMAILS,
};
export const ADD_GUIDE = "On his Google Calendar it can have guests and repeat; he sees who gets an email and says yes first.";
export const CHANGE_GUIDE = "On his Google Calendar, open shows an event's guests with their addresses and answers, and how it repeats; change and delete work there too, guests and repeats included, and he says yes first when anyone else is on it. Use these rather than apps for his Google Calendar.";

const SCOPES: Record<Scope, string> = { one: "Only this date", following: "This date and the later ones", all: "Every date" };
const who = ({ name, email }: { name?: string; email?: string }) => email && name && name !== email ? `${name} (${email})` : email ?? name ?? "a guest";
const lower = (email?: string) => String(email ?? "").trim().toLowerCase();
/** A day or a time with its date, which a card that waits for days still needs. */
const dated = (start: number, end: number, all_day: boolean | undefined, timeZone: string) => {
  const last = all_day ? end - 1 : end, one = localDay(start, timeZone) === localDay(last, timeZone);
  const clock = new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "2-digit" }).format(end).replace(":00", "").toLowerCase();
  return when(start, timeZone, all_day, 0) + (one ? all_day ? "" : ` to ${clock}` : ` to ${when(last, timeZone, all_day, 0)}`);
};
const pressOf = async (run: string, edit: object) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([run, edit]))))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
const emailed = (told: { name?: string; email?: string }[], tell: boolean, unlisted?: boolean) =>
  told.length || unlisted ? [{ label: "Email", value: tell ? `Google Calendar emails ${[...told.map(who), ...(unlisted ? ["guests it didn't list here"] : [])].join(", ")}` : "Nobody gets an email about this" }] : [];

const APART = "That date was moved on its own, so it can't move the others. Use another date of it to move them all.";

/** The repeat it was given, which has to start on `on`: `apart` when that is the series' day and not where this date was moved to. */
function checked(value: unknown, on: string, apart = false): Repeat {
  const repeat = repeatOf(value);
  if (!repeat) throw new Refusal("That isn't a way an event can repeat. Set until or count, not both; days goes with week and nth with month.");
  const first = firstDay(repeat, on);
  if (first !== on) throw new Refusal(apart ? APART : `That repeat doesn't fall on ${on}. Its first day would be ${first}; start the event there.`);
  if (!fits(repeat, on)) throw new Refusal(`That repeat doesn't fall on ${on}. Pick the nth that day is, or another day.`);
  if (repeat.until && repeat.until < on) throw new Refusal("That repeat ends before the event does.");
  return repeat;
}

const saved = async (events: Events, edit: EventEdit) => {
  const { ok, text, unsure } = await events.save(edit);
  return ok ? text : unsure ? `Failed: ${text} Don't do it again; tell him to check.` : `Not done: ${text}`;
};

const invited = (value: unknown): Guest[] => (Array.isArray(value) ? value : []).map((one) => ({ email: String(one?.email ?? "").trim(), ...(one?.name ? { name: String(one.name).trim() } : {}) }));

/** Where the event `id` from agenda is on his Google Calendar, or undefined when it's on none of its calendars. */
export async function onHisGoogle(calendar: Calendar, { apps, run, google }: { apps: string[]; run?: Parameters<Calendar["calendars"]>[1]; google?: GoogleCalendarRoute }, id: string) {
  const scope = google && googleScope(google);
  if (!scope || !id.startsWith(scope)) return undefined;
  const found = (await calendar.calendars(apps, run, true, google)).find((one) => one.id.startsWith(scope) && id.startsWith(googleEventId(scope, "", one.default ? undefined : one.id.slice(scope.length))));
  return found && { google, calendar: found.id, event: id };
}
type Place = NonNullable<Awaited<ReturnType<typeof onHisGoogle>>>;

export async function openEvent({ edits }: Events, { google, calendar, event }: Place, timeZone: string): Promise<EventDetails> {
  const on = onGoogle(google, { calendar, event });
  return edits.details(google, on.calendar, on.event!, timeZone);
}

/** Adds an event with guests or a repeat, once he says yes when anyone is invited. */
export async function addShared(events: Events, args: Asked, event: { calendar: string; title: string; start: number; end: number; all_day?: boolean; place?: string; notes?: string }, timeZone: string): Promise<string> {
  const { calendar, title, start, end, all_day, place, notes } = event;
  const repeat = args.repeat ? checked(args.repeat, localDay(start, timeZone)) : undefined, add = invited(args.guests);
  const change: EventChange = { title, start, end, ...(all_day ? { all_day } : {}), ...(place ? { place } : {}), ...(notes ? { notes } : {}), ...(add.length ? { add } : {}), ...(repeat ? { repeat } : {}) };
  const tell = add.length > 0 && args.email_guests !== false;
  const edit: EventEdit = { calendar, title, press: await pressOf(events.run, { calendar, change }), scope: "all", tell, change };
  if (!add.length) return saved(events, edit);
  return events.ask({
    title: `Add "${title}" with ${add.length > 2 ? `${add.length} guests` : add.map(({ name, email }) => name ?? email).join(" and ")}`, yes: "Add",
    details: [{ label: "When", value: dated(start, end, all_day, timeZone) }, ...(repeat ? [{ label: "Repeats", value: sayRepeat(repeat, localDay(start, timeZone)) }] : []), { label: "Guests", value: add.map(who).join(", ") },
      ...(place ? [{ label: "Place", value: place }] : []), ...(notes ? [{ label: "Notes", value: notes }] : []), ...emailed(add, tell)],
    action: { tool: REMY_EVENT, arguments: { ...edit } },
  });
}

/** Changes or deletes an event on his Google Calendar: at once when it's his alone, else once he says yes. */
export async function changeShared(events: Events, at: Place, args: Asked, times: (now: EventDetails) => { start: number; end: number; all_day: boolean } | undefined, timeZone: string): Promise<string> {
  const now = await openEvent(events, at, timeZone), gone = args.action === "delete";
  const { title, start, end, all_day } = now;
  if (now.scopes && !args.dates) throw new Refusal("That event repeats. Say which dates it's for with dates; ask him if he didn't say.");
  const scope: Scope = (now.scopes && args.dates) || "one";
  if (now.scopes && !(gone ? now.scopes.delete : now.scopes.change).includes(scope) && !(!gone && args.repeat === null && now.scopes.delete.includes(scope))) throw new Refusal(`That can't be done for ${SCOPES[scope].toLowerCase()} of this event. It can for: ${(gone ? now.scopes.delete : now.scopes.change).join(", ")}.`);
  // More than one date can have people this one doesn't, and Google emails them too.
  const others = (scope === "one" ? now.guests : now.everyone ?? now.guests).filter(({ you }) => !you);
  const was: Seen = { title, start, end, ...(all_day ? { all_day } : {}), guests: now.guests.flatMap(({ email }) => email ?? []), ...(now.rule ? { rule: now.rule } : {}), ...(now.everyone ? { everyone: now.everyone.flatMap(({ email }) => email ?? []) } : {}) };
  const { calendar, event } = at, base = { calendar, event, title, scope, was };
  const details = [{ label: "Event", value: `${title}, ${dated(start, end, all_day, timeZone)}` }, ...(now.scopes ? [{ label: "Dates", value: SCOPES[scope] }] : [])];
  if (gone) {
    const tell = !now.theirs && (others.length > 0 || now.unlisted === true) && args.email_guests !== false;
    return events.ask({ title: `Delete "${title}"`, yes: "Delete", details: [...details, ...(now.theirs ? [{ label: "Email", value: "It only leaves his calendar. Nobody is told" }] : emailed(others, tell, now.unlisted))],
      action: { tool: REMY_EVENT, arguments: { ...base, press: await pressOf(events.run, { event, scope, gone }), tell, change: {}, gone } } });
  }
  const here = new Set(now.guests.map(({ email }) => lower(email)));
  const add = invited(args.add_guests).filter(({ email }) => !here.has(lower(email)));
  const off = (Array.isArray(args.remove_guests) ? args.remove_guests : []).map((one: unknown) => {
    const guest = [...now.guests, ...others].find(({ email }) => lower(email) === lower(String(one)));
    if (!guest || guest.you || guest.organizer) throw new Refusal(guest ? "He and the organizer can't be taken off." : `${one} isn't a guest. Guests: ${others.map(who).join(", ") || "none"}.`);
    return guest;
  }) as EventGuest[];
  const next = times(now), moved = next && (next.start !== start || next.end !== end || next.all_day !== Boolean(all_day)) ? next : undefined;
  const to = localDay(moved?.start ?? start, timeZone), stays = to === localDay(start, timeZone);
  // Its series still has a date moved on its own on the day it was, and that's what a repeat is measured from.
  const on = now.day && stays ? now.day : to;
  if (scope === "all" && now.day && !stays) throw new Refusal(APART);
  const repeat = args.repeat === undefined ? undefined : args.repeat === null ? now.rule ? null : undefined : checked(args.repeat, on, on !== to);
  const renamed = args.title && args.title !== title ? String(args.title) : undefined;
  const change: EventChange = {
    ...(renamed ? { title: renamed } : {}), ...(moved ?? {}), ...(typeof args.place === "string" ? { place: args.place } : {}), ...(typeof args.notes === "string" ? { notes: args.notes } : {}),
    ...(add.length ? { add } : {}), ...(off.length ? { remove: off.map(({ email }) => email!) } : {}), ...(repeat === undefined ? {} : { repeat }),
  };
  if (!Object.keys(change).length) throw new Refusal("That's how the event already is.");
  if (now.can === "nothing" || (now.can === "invite" && Object.keys(change).some((key) => key !== "add"))) throw new Refusal(now.can === "invite" ? "Only its organizer can change that event. He can still add guests." : "Only its organizer can change that event.");
  const told = [...others, ...add.filter(({ email }) => !others.some((one) => lower(one.email) === lower(email)))], tell = told.length > 0 && args.email_guests !== false;
  const edit: EventEdit = { ...base, press: await pressOf(events.run, { event, scope, change }), tell, change };
  const reset = scope === "all" && (moved || repeat) ? now.apart ?? 0 : 0;
  // Ending a repeat takes its other dates off his calendar, so that waits for his yes like a delete.
  if (!told.length && !reset && repeat !== null && events.quiet) return saved(events, edit);
  const only = Object.keys(change).join(), named = (people: { name?: string; email?: string }[]) => people.length > 2 ? `${people.length} guests` : people.map(({ name, email }) => name ?? email).join(" and ");
  return events.ask({
    title: only === "add" ? `Invite ${named(add)} to "${title}"` : only === "remove" ? `Take ${named(off)} off "${title}"` : `Change "${title}"`, yes: only === "add" ? "Invite" : "Save",
    details: [
      ...details, ...(renamed ? [{ label: "New title", value: renamed }] : []), ...(moved ? [{ label: "New time", value: dated(moved.start, moved.end, moved.all_day, timeZone) }] : []),
      ...(repeat === undefined ? [] : [{ label: "Repeats", value: repeat ? sayRepeat(repeat, on) : "No longer" }]), ...(add.length ? [{ label: "Adds", value: add.map(who).join(", ") }] : []), ...(off.length ? [{ label: "Takes off", value: off.map(who).join(", ") }] : []),
      ...(change.place === undefined ? [] : [{ label: "Place", value: change.place || "None" }]), ...(change.notes === undefined ? [] : [{ label: "Notes", value: change.notes || "None" }]),
      ...(reset ? [{ label: "Changed dates", value: `${reset === 1 ? "One date that was changed or deleted on its own" : `${reset} dates that were changed or deleted on their own`} may go back to how the rest are` }] : []), ...emailed(told, tell),
    ],
    action: { tool: REMY_EVENT, arguments: { ...edit } },
  });
}
