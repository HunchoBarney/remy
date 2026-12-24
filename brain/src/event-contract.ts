import type { Repeat } from "./repeats.ts";

/**
 * The messages between Home and the brain for one Google event with its guests and how it repeats. Home uses them only when the
 * brain lists `EVENT_EDIT` in `features`. This file imports only types, so Home can use it without the brain's packages.
 */
export const EVENT_EDIT = "event.edit";

/** A guest an event has, with their answer. */
export interface EventGuest { name: string; email?: string; status?: "yes" | "no" | "maybe" | "pending"; organizer?: boolean; you?: boolean }

export type Scope = "one" | "following" | "all";
/** A guest he adds; an address is all that tells two people with one name apart. */
export interface Guest { email: string; name?: string }
/** The event as he last saw it. `rule` is its repeat as Google wrote it, and `everyone` whoever was on any of its dates. */
export interface Seen { title: string; start: number; end: number; all_day?: boolean; guests: string[]; rule?: string[]; everyone?: string[] }
/** Only what he changed. A null `repeat` makes it happen once. */
export interface EventChange { title?: string; start?: number; end?: number; all_day?: boolean; place?: string; notes?: string; add?: Guest[]; remove?: string[]; repeat?: Repeat | null }

/** What the window needs before it lets him change an event: `can` is what Google lets him do to it. */
export interface EventDetails {
  title: string; start: number; end: number; all_day?: boolean; place?: string; notes?: string; guests: EventGuest[]; can: "change" | "invite" | "nothing";
  /** There only when it repeats; `repeat` only when Remy can write that rule. */
  rule?: string[]; repeat?: Repeat; says?: string; scopes?: { change: Scope[]; delete: Scope[] };
  /** Everyone else on the series or on any date of it, which can differ from who is on this one. */
  everyone?: EventGuest[];
  /** Dates of the series that were moved, changed or cancelled by themselves: from this one on, and in all of it. */
  odd?: number; apart?: number;
  /** The day the series has this date on, when it was moved to another by itself. */
  day?: string;
  /** Someone else organizes it, so deleting it only takes it off his calendar. */
  theirs?: true;
  /** Google left some guests off its list. */
  unlisted?: true;
}
/** What a window asks about one event, by the calendar's and the event's ids as it has them. */
export type EventAsk = { type: "event.open"; id: string; calendar: string; event: string }
  | { type: "event.save" | "event.delete"; id: string; calendar: string; event?: string; press: string; scope: Scope; tell: boolean; was?: Seen; change?: EventChange };
/** What came of a Save or a Delete. `half`: the later dates were changed but the older ones still have to be trimmed, which the same press finishes. */
export interface EventSaved { type: "event.saved"; id: string; event?: string; said: string; half?: true }
