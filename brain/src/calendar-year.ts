import { connectionKey } from "./apps.ts";
import { type Calendar, CALENDAR_APPS, type CalendarSource, DAY, EVENT_PAGE_SIZE, eventKey, type GoogleCalendarRoute, googleEvent, googleScope, MAX_CALENDARS, MAX_RANGE, native, Refusal, REMY, SEARCH_CALENDARS_AT_ONCE, SEARCH_PAGE_SIZE, SEARCH_PAGES } from "./calendar.ts";
import { type Mark, markOf, readMarks, sentMark, type YearPage, yearKey } from "./calendar-marks.ts";
import { type Execute, googleCalendarPage } from "./feed.ts";

/** A leap year, and the hour the clocks may add. */
const YEAR = 367 * DAY;
type Source = CalendarSource & { default?: boolean };
type Event = Parameters<typeof markOf>[1];

/** Every event of one calendar in a part of a year, in as few reads as its app allows. `cut` hears that some are missing. */
async function yearEvents(cache: Calendar["cache"], source: Source, id: string, run: Execute, from: number, to: number, timeZone: string, cut: () => void): Promise<Event[]> {
  if (source.source !== "googlecalendar") {
    // Outlook gives no way to its next page, so its year is read in shorter ranges, and a full one again in halves
    const found = new Map<string, Event>();
    const read = async (start: number, end: number) => {
      let short = false;
      const events = await CALENDAR_APPS[source.source].events(run, id, start, end, timeZone, undefined, () => { short = true; }, true, { cache, kind: "year" });
      const middle = start + Math.ceil((end - start) / 2);
      if (short && events.length > EVENT_PAGE_SIZE / 2 && end - start > DAY) return void (await read(start, middle), await read(middle, end));
      if (short) cut();
      for (const event of events) found.set(event.id, event);
    };
    for (let start = from; start < to; start += MAX_RANGE) await read(start, Math.min(to, start + MAX_RANGE));
    return [...found.values()];
  }
  const found: Event[] = [];
  let pageToken: string | undefined;
  for (let read = 0; read < SEARCH_PAGES; read++) {
    let page: ReturnType<typeof googleCalendarPage>;
    try {
      page = googleCalendarPage(await run("GOOGLECALENDAR_EVENTS_LIST", {
        calendarId: id, timeMin: new Date(from).toISOString(), timeMax: new Date(to).toISOString(), singleEvents: true, orderBy: "startTime", maxResults: SEARCH_PAGE_SIZE, ...(pageToken ? { pageToken } : {}),
      }));
    } catch (error) {
      if (!read || error instanceof Refusal) throw error;
      break;
    }
    if (page.malformed) cut();
    found.push(...page.rows.filter((event) => event.status !== "cancelled").map((event) => googleEvent(event, timeZone)));
    pageToken = page.cursor;
    if (!pageToken) return found;
  }
  cut();
  return found;
}

/**
 * When every event of a year, or of a part of one, is on the calendars he shows: only times, since a whole year of whole events is
 * more than the Mac takes in one message. A calendar that couldn't be read has no `marks`, and its app is in `incomplete`. `cut`
 * names the calendars that came only in part, and the apps whose list of calendars did.
 */
export async function readYear(calendar: Calendar, { apps, run, google }: { apps: string[]; run?: Execute; google?: GoogleCalendarRoute }, from: number, to: number, timeZone: string, retry: boolean) {
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) throw new Refusal("Choose the days to show.");
  const end = Math.min(to, from + YEAR);
  const current = calendar.cache.guard();
  const lists: Parameters<Calendar["calendars"]>[4] = new Map();
  const calendars = await calendar.calendars(apps, run, false, google, lists, retry);
  current();
  const incomplete = new Set<string>();
  const missing = (app: string) => { incomplete.add(CALENDAR_APPS[app].name); };
  const cut = { calendars: [] as string[], lists: apps.filter((app) => CALENDAR_APPS[app] && (!calendars.some(({ source }) => source === app) || lists!.get(app)?.error || lists!.get(app)?.incomplete)) };
  cut.lists.forEach(missing);
  const marks: Record<string, Mark[]> = {};
  const pages = new Map<string, YearPage>();
  const shown = calendars.filter((source) => source.shown && source.source !== REMY);
  const left = shown.filter((source, i) => {
    const read = shown.slice(0, i).filter((other) => other.source === source.source).length < MAX_CALENDARS;
    if (!read) missing(source.source);
    return read;
  });
  const each = async () => {
    for (let source = left.shift(); source; source = left.shift()) {
      current();
      const { source: app, id } = source, route = app === "googlecalendar" ? google : undefined;
      const own = route ? id.slice(googleScope(route).length) : native(id);
      try {
        const prefix = `${eventKey(app, route)}${own}:`;
        const page = await calendar.cache.read<YearPage>(yearKey(prefix, from, end), async () => {
          const checked_at = calendar.now();
          let short = false;
          const marks = await readMarks(calendar.cache, prefix, from, end, checked_at, async () => {
            const events = await yearEvents(calendar.cache, source, own, route?.run ?? run!, from, end, timeZone, () => { short = true; });
            const timed = events.filter((event) => Number.isFinite(event.start) && Number.isFinite(event.end));
            short ||= timed.length < events.length;
            return timed.map((event) => markOf(source, event));
          });
          if (calendar.now() - marks.oldest_at >= calendar.cache.keeps) throw new Error("Calendar read expired");
          return { ...marks, incomplete: short, checked_at };
        }, calendar.cache.keeps, undefined, (kept) => retry && kept.incomplete);
        current();
        pages.set(id, page);
      } catch (error) {
        if (error instanceof Refusal) throw error;
        console.error(JSON.stringify({ event: "calendar_year_failed", app, error: error instanceof Error ? error.name : "error" }));
        missing(app);
      }
    }
  };
  await Promise.all(Array.from({ length: SEARCH_CALENDARS_AT_ONCE }, each));
  const key = google && lists!.has("googlecalendar") ? await connectionKey("googlecalendar", google.account.id) : undefined;
  current();
  for (const { id, source } of shown) {
    const page = pages.get(id);
    if (!page) continue;
    if (calendar.now() - (page.oldest_at ?? page.checked_at) >= calendar.cache.keeps) { missing(source); continue; }
    marks[id] = page.rows.map(sentMark);
    if (page.incomplete) { cut.calendars.push(id); missing(source); }
  }
  if (calendars.find(({ id }) => id === REMY)?.shown) marks[REMY] = calendar.own(from, end).map((event) => sentMark(markOf({ source: REMY }, event)));
  if (end < to) incomplete.add("Remy");
  return {
    calendars: calendars.map(({ default: _, ...source }) => source.source === "googlecalendar" && key ? { ...source, connection_key: key } : source),
    events: [], marks, cut, incomplete: [...incomplete].sort(),
  };
}
