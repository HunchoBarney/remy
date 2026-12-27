import { type ActivityItem, unknownOutcome } from "./apps.ts";
import { ACCEPT_MS, activity, DAY, EVENT_PAGE_SIZE, type Calendar, type GoogleCalendarRoute, googleEvent, type GoogleRow, himself, InviteMoved, proof, Refusal, SEARCH_PAGES, when } from "./calendar.ts";
import { type Execute, feedFailure, googleCalendarPage, googleEventId, line, time } from "./feed.ts";

/** Answering an invite from his Google Calendar with yes, no or maybe. */

/** An answer he pressed on an invite, with what its row showed: `key` is its Google account's, `at` when he pressed. */
export interface InvitePress {
  key: string; event: string; answer: "yes" | "no" | "maybe"; scope: "one" | "all"; at: number;
  shown: { title: string; start: number; end: number; all_day?: boolean; series?: string };
}

/** All the calls of one answer, both writes to a series included, end this long after his press. */
const ANSWER_MS = 55_000;
const GOOGLE_ANSWER = { yes: "accepted", no: "declined", maybe: "tentative" };
const SAID = { yes: "Accepted", no: "Declined", maybe: "Said maybe to" };

/** The answer a window pressed, checked; a refusal says what's wrong with it. */
export function invitePress(message: { event?: unknown; answer?: unknown; scope?: unknown; shown?: unknown }, at: number): InvitePress {
  const { answer, scope } = message;
  const [, key, event] = /^googlecalendar(?:-view)?:([0-9a-f]{64}):p:(.+)$/.exec(String(message.event ?? "")) ?? [];
  if (!event) throw new Refusal("Remy can't answer that invite.");
  if (answer !== "yes" && answer !== "no" && answer !== "maybe") throw new Refusal("Answer yes, no or maybe.");
  if (scope !== "one" && scope !== "all") throw new Refusal("Say whether that's for this event or for every one.");
  const { title, start, end, all_day, series } = (message.shown ?? {}) as Record<string, unknown>;
  if (typeof title !== "string" || typeof start !== "number" || typeof end !== "number" || !(Math.abs(start) < 8e15 && Math.abs(end) < 8e15 && end >= start)
    || (series !== undefined && (typeof series !== "string" || !series))) throw new Refusal("Refresh the calendar first.");
  if (scope === "all" && !series) throw new Refusal("That event doesn't repeat.");
  return { key, event, answer, scope, at, shown: { title, start, end, ...(all_day === true ? { all_day } : {}), ...(series ? { series: series as string } : {}) } };
}

/** The event `press` names on the account's main calendar as Google has it this moment; undefined when nothing is there at the time shown. A list cut short is a failed read. */
async function pressedEvent(run: Execute, { event, shown }: InvitePress): Promise<GoogleRow | undefined> {
  // A whole day starts at another hour in the calendar's own time zone, and a feed row keeps it at midnight UTC.
  const around = shown.all_day ? DAY : 60 * 1000;
  let pageToken: string | undefined;
  for (let read = 0; read < SEARCH_PAGES; read++) {
    const page = googleCalendarPage(await run("GOOGLECALENDAR_EVENTS_LIST", {
      calendarId: "primary", timeMin: new Date(shown.start - around).toISOString(), timeMax: new Date(shown.end + around).toISOString(),
      singleEvents: true, maxResults: EVENT_PAGE_SIZE, ...(pageToken ? { pageToken } : {}),
    }));
    const found = page.rows.find((row) => row.id === event);
    if (found) return found;
    if (page.malformed) break;
    if (!page.cursor) return undefined;
    pageToken = page.cursor;
  }
  throw new Error("Google Calendar's list was cut short.");
}

/** Why the invite he pressed can't be answered as its row showed it, or nothing when it can. */
function notAsShown(row: GoogleRow | undefined, shown: InvitePress["shown"], timeZone: string): string | undefined {
  if (!row) return "That invite has moved or gone. Check it, then answer again.";
  if (row.status === "cancelled") return "That event was cancelled.";
  if (row.organizer?.self || himself(row)?.organizer) return "That's your own event.";
  const event = googleEvent(row, timeZone);
  if (!event.answer) return "That event isn't an invite.";
  // A feed row has the title on one line and a whole day at midnight UTC, where the calendar has it in his time zone.
  const titles = [event.title, line(row.summary, 200)];
  const spans = [[event.start, event.end], ...(event.all_day ? [[time(row.start?.date, NaN), time(row.end?.date, NaN)]] : [])];
  if (!titles.includes(shown.title) || !spans.some(([start, end]) => start === shown.start && end === shown.end)
    || Boolean(event.all_day) !== Boolean(shown.all_day) || event.answer.series !== shown.series) return "That invite has changed. Check it, then answer again.";
}

/**
 * Answers the invite he pressed on the main calendar of its own Google account, which tells its organizer. Google is read first:
 * nothing is sent unless the event is still as its row showed it, and nothing needs to be when Google already has this answer.
 * The receipt is `verified` only when Google shows the answer on it: otherwise it was sent, not confirmed. `said` is the line for the record.
 */
export async function answerInvite(calendar: Calendar, route: () => Promise<GoogleCalendarRoute>, press: InvitePress, timeZone: string, stopped: () => boolean): Promise<{ item: ActivityItem; said: string } | undefined> {
  const { event, answer, scope, shown, at } = press;
  const scoped = (id: string) => googleEventId(`googlecalendar:${press.key}:`, id);
  return calendar.answerOnce(scoped(event), async () => {
    const google = await route();
    const within = (ms: number) => AbortSignal.timeout(Math.max(0, Math.min(ms, at + ANSWER_MS - calendar.now())));
    const read = (ms: number) => {
      const signal = within(ms);
      return pressedEvent((tool, args) => google.run(tool, args, signal), press);
    };
    const wanted = GOOGLE_ANSWER[answer];
    const his = (row: GoogleRow | undefined) => himself(row)?.responseStatus;
    /** The event with his answer to `id` on it, once Google shows it; undefined when nobody can tell. `proves`: whether finding it on the pressed event would show this answer landed. */
    const send = async (id: string, proves: boolean): Promise<GoogleRow | undefined> => {
      const data = await google.run("GOOGLECALENDAR_PATCH_EVENT", { calendar_id: "primary", event_id: id, rsvp_response: wanted }, within(ACCEPT_MS.write)).catch((error) => {
        if (!unknownOutcome(error)) throw error;
      }) as (GoogleRow & { response_data?: GoogleRow }) | undefined;
      const written = data?.response_data ?? data;
      if (his(written) === wanted) return written;
      if (his(written) !== undefined) throw new Refusal("Google Calendar didn't record your answer. Try again.");
      const row = proves ? await read(ACCEPT_MS.reread).catch(() => undefined) : undefined;
      return his(row) === wanted ? row : undefined;
    };
    const before = await read(ACCEPT_MS.read).catch((error) => {
      console.error(JSON.stringify({ event: "invite_read_failed", ...feedFailure(error) }));
      throw new Refusal("Couldn't check that invite in Google Calendar, so nothing was sent. Try again.");
    });
    try {
      const problem = notAsShown(before, shown, timeZone);
      if (problem) throw new InviteMoved(problem);
      const already = his(before) === wanted;
      if (scope === "one" && already) return undefined;
      if (stopped()) throw new Refusal("Stopped before answering the invite.");
      if (calendar.now() - at > ACCEPT_MS.before) throw new Refusal("That took too long, so nothing was sent. Try again.");
      let row = await send(scope === "all" ? shown.series! : event, scope === "one" || !already);
      if (row && scope === "all" && row.id !== event) {
        // An answer he gave this one by itself stays when the series gets another, so it's sent again for this one.
        const latest = await read(ACCEPT_MS.reread).catch(() => undefined);
        row = his(latest) === wanted ? latest : his(latest) && await send(event, true).catch(() => undefined);
      }
      console.log(JSON.stringify({ event: "calendar_write", app: "googlecalendar", op: "rsvp" }));
      const { title, start, all_day } = googleEvent(before!, timeZone);
      const what = scope === "all" ? `every "${title}"` : `"${title}" on ${when(start, timeZone, all_day, calendar.now())}`;
      const said = `${SAID[answer]} ${what}`;
      return { said, item: activity({ app: "googlecalendar", text: row ? said : `Sent your ${answer} to ${what}, not confirmed`, undoable: false, ...(row ? { ...proof(row.htmlLink), verified: true } : { verified: false }) }) };
    } finally {
      calendar.forget(google);
    }
  }, shown.series && scoped(shown.series));
}
