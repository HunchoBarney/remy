import { scanAll, type ScanRead } from "./bulk.ts";
import { instant, localDay, nextDay, startOfDay } from "./calendar.ts";
import { googleCalendarEvents, googleEventId, HOME_MAIL_REFRESH_MS, line, list } from "./feed.ts";
import { CALENDAR_CONNECT_RULE, calendarConnectScope, type Candidate } from "./suggest.ts";

export const CONNECT_CALENDAR_DAYS = 30;
const PAGE_SIZE = 100;
const PAGES = 8;
const READ_MS = 35_000;

interface ConnectedEvent {
  id: string;
  title: string;
  start: number;
  end: number;
  needsReply: boolean;
  url?: string;
}

function calendarLink(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && !url.username && !url.password && !url.port
      && (url.hostname === "calendar.google.com" || url.hostname === "www.google.com")
      && url.pathname.startsWith("/calendar/")) return url.href;
  } catch { return; }
}

export async function readConnectedCalendar(run: ScanRead, now: number, timeZone: string, deadline: AbortSignal) {
  const until = startOfDay(nextDay(localDay(now, timeZone), CONNECT_CALENDAR_DAYS), timeZone);
  const cursors = new Set<string>();
  let invalid = false;
  const rows = await scanAll(async (tool, args, signal) => {
    type Page = { items?: unknown; nextPageToken?: unknown };
    const body = await run(tool, args, signal) as (Page & { response_data?: Page }) | null;
    const raw = body?.items ?? body?.response_data?.items;
    const items = googleCalendarEvents(body).filter(({ id }) => typeof id === "string" && id.length > 0);
    if (Array.isArray(raw) && raw.length !== items.length) invalid = true;
    const cursor = body?.response_data?.nextPageToken ?? body?.nextPageToken;
    if (cursor != null && typeof cursor !== "string") invalid = true;
    return { items, cursor };
  }, {
    tool: "GOOGLECALENDAR_EVENTS_LIST", cursor: "pageToken",
    args: { calendarId: "primary", timeMin: new Date(now).toISOString(), timeMax: new Date(until).toISOString(),
      singleEvents: true, orderBy: "startTime", maxResults: PAGE_SIZE,
      fields: "items(id,status,summary,start,end,htmlLink,organizer(self),attendees(self,responseStatus)),nextPageToken" },
    items: (page) => page.items as ReturnType<typeof googleCalendarEvents>,
    next: (page) => {
      if (typeof page.cursor !== "string" || !page.cursor) return;
      if (cursors.has(page.cursor)) { invalid = true; return; }
      cursors.add(page.cursor);
      return page.cursor;
    },
  }, { key: (event) => typeof event.id === "string" ? event.id : undefined, maxPages: PAGES,
    limits: { items: PAGE_SIZE * PAGES, ms: READ_MS }, deadline: AbortSignal.any([deadline, AbortSignal.timeout(READ_MS)]) });
  const events: ConnectedEvent[] = [];
  for (const row of rows.items) {
    if (row.status === "cancelled") continue;
    const start = instant(row.start?.dateTime ?? row.start?.date, timeZone);
    const end = instant(row.end?.dateTime ?? row.end?.date, timeZone);
    if (typeof row.id !== "string" || !row.id || !Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
      invalid = true;
      continue;
    }
    if (end <= now || start >= until) continue;
    const url = calendarLink(row.htmlLink);
    const needsReply = row.organizer?.self !== true
      && list(row.attendees).some(({ self, responseStatus }) => self === true && responseStatus === "needsAction");
    events.push({ id: row.id, title: line(row.summary, 200) ?? "Untitled event", start, end, needsReply, ...(url ? { url } : {}) });
  }
  return { events, read: rows.scanned, incomplete: invalid || rows.stopped !== undefined };
}

export function calendarConnectOffers(events: readonly ConnectedEvent[], account: string, now: number, timeZone: string): Candidate[] {
  const format = new Intl.DateTimeFormat("en-US", { timeZone, month: "short", day: "numeric" });
  return events.flatMap((event) => {
    if (!event.needsReply || event.start <= now || !event.url) return [];
    const { title, url, start } = event;
    const item = googleEventId("googlecalendar:" + account + ":", event.id);
    const id = CALENDAR_CONNECT_RULE.id + ":" + item;
    const why = `Invitation for ${format.format(start)}.`;
    return [{ app: calendarConnectScope(account), item, deadline: start, suggestion: {
      id, kind: "offer", rule: CALENDAR_CONNECT_RULE, title, detail: why, why, at: now, expires_at: Math.min(start, now + HOME_MAIL_REFRESH_MS), mail_rank: 3,
      source: [{ from: { name: "Google Calendar" }, text: title, at: now, app: "googlecalendar", url }],
    } }];
  });
}
