import type { CalEvent, PlanCache } from "./calendar.ts";
import type { Related } from "./feed.ts";
import type { Sql } from "./memory.ts";

/** Today's next meetings with guests get one Gmail search each. */
const PREP_EVENTS = 3;
/** A failed search is tried again after this long, not on every read. */
const PREP_RETRY_MS = 60 * 60 * 1000;

const guests = (event: CalEvent) => (event.attendees ?? []).filter((attendee) => !attendee.you && attendee.email).map((attendee) => attendee.email!.replace(/[^\w.+@-]/g, "")).filter(Boolean);

/** The last Gmail thread with a meeting's guests, kept for the day. */
export class CalendarPrep {
  /** The searches on their way, so two reads of the same day search once. */
  private readonly searching = new Map<string, { current: () => void; found: Promise<Related[] | undefined> }>();

  constructor(private readonly sql: Sql, private readonly now: () => number, private readonly cache: PlanCache) {
    sql.exec("CREATE TABLE IF NOT EXISTS calendar_prep (event TEXT NOT NULL, day TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (event, day))");
  }

  /** What is kept for the next of `today`'s events with guests, and the ones still to search for. */
  kept(events: CalEvent[], today: string): { prep: Map<string, Related[]>; missing: CalEvent[] } {
    const now = this.now();
    this.sql.exec("DELETE FROM calendar_prep WHERE day != ?", today);
    const prep = new Map<string, Related[]>();
    const missing = events.filter((event) => !event.all_day && event.end > now && guests(event).length).slice(0, PREP_EVENTS).filter((event) => {
      const kept = this.sql.exec("SELECT value FROM calendar_prep WHERE event = ? AND day = ?", event.id, today).toArray()[0];
      const value = kept ? JSON.parse(String(kept.value)) : undefined;
      if (Array.isArray(value)) prep.set(event.id, value);
      return !Array.isArray(value) && !(value && now - Number(value.failed) < PREP_RETRY_MS);
    });
    return { prep, missing };
  }

  /** One search for each of these meetings; one that fails brings nothing. */
  async find(events: CalEvent[], today: string, search: (query: string) => Promise<Related[]>): Promise<Map<string, Related[]>> {
    return new Map(await Promise.all(events.map(async (event): Promise<[string, Related[]]> => [event.id, await this.shared(event, today, search) ?? []])));
  }

  private shared(event: CalEvent, today: string, search: (query: string) => Promise<Related[]>): Promise<Related[] | undefined> {
    const under = this.searching.get(event.id);
    const current = this.cache.guard();
    try {
      under?.current();
      // The other read's search may have stopped with its chat, so this read then asks for itself
      if (under) return under.found.then((found) => found ?? this.ask(event, today, search, current));
    } catch { /* His apps changed since it began */ }
    const found = this.ask(event, today, search, current).finally(() => { if (this.searching.get(event.id)?.found === found) this.searching.delete(event.id); });
    this.searching.set(event.id, { current, found });
    return found;
  }

  private async ask(event: CalEvent, today: string, search: (query: string) => Promise<Related[]>, current: () => void): Promise<Related[] | undefined> {
    const now = this.now();
    const keep = (value: unknown) => this.sql.exec("INSERT OR REPLACE INTO calendar_prep (event, day, value) VALUES (?, ?, ?)", event.id, today, JSON.stringify(value));
    try {
      const found = await search(guests(event).slice(0, 10).map((email) => `from:${email} OR to:${email}`).join(" OR "));
      current();
      keep(found);
      return found;
    } catch (error) {
      current();
      keep({ failed: now });
      console.error(JSON.stringify({ event: "calendar_prep_failed", error: error instanceof Error ? error.name : "error" }));
      return undefined;
    }
  }
}
