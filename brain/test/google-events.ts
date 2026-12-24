/** A made-up Google Calendar for tests and the local rig: series, dates of their own, guests' answers, who gets an email, and writes that are refused or never answered. */

type Row = Record<string, any>;
export interface Email { to: string; about: string; kind: "invite" | "update" | "cancel" }

const DAY = 86_400_000;
const WEEK = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
const fail = (status: number, message: string) => Object.assign(new Error(message), { status });
const parts = (at: number, timeZone: string) => Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(at).map(({ type, value }) => [type, value]));
const dayIn = (at: number, zone: string) => { const { year, month, day } = parts(at, zone); return `${year}-${month}-${day}`; };
/** The instant a clock in `zone` reads `day` at the time of day `like` has there. */
const sameTime = (day: string, like: number, zone: string) => {
  const { hour, minute, second } = parts(like, zone), wanted = Date.parse(`${day}T${hour}:${minute}:${second}Z`);
  let at = wanted;
  for (let n = 0; n < 3; n++) { const p = parts(at, zone); at += wanted - Date.parse(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}Z`); }
  return at;
};
const stamp = (at: number) => new Date(at).toISOString().replace(/[-:]|\.\d{3}/g, "");
const iso = (at: number) => new Date(at).toISOString().replace(".000Z", "Z");
const timeOf = (time: Row) => Date.parse(time.dateTime ?? `${time.date}T00:00:00Z`);

export class GoogleEvents {
  readonly rows = new Map<string, Row>();
  readonly emails: Email[] = [];
  readonly writes: Row[] = [];
  /** How the coming writes go: refused, landed with its answer lost, or lost before it landed. */
  readonly next: ("ok" | "refuse" | "land-lost" | "lost")[] = [];
  /** Reads fail while this is set. */
  down = false;
  private made = 0;
  readonly me: string;
  readonly zone: string;
  constructor(me = "me@example.com", zone = "America/Los_Angeles") { this.me = me; this.zone = zone; }

  add(row: Row): Row {
    const id = row.id ?? `event${++this.made}`;
    const full = { status: "confirmed", iCalUID: `${id}@google.com`, htmlLink: `https://calendar.google.com/event?eid=${id}`, organizer: { email: this.me, self: true }, ...row, id };
    this.rows.set(id, full);
    return this.touch(full);
  }

  private touch(row: Row): Row {
    row.etag = `"${++this.made}"`;
    row.attendees = row.attendees?.map((one: Row) => ({ responseStatus: "needsAction", ...one, ...(one.email === this.me ? { self: true } : {}), ...(one.email === row.organizer.email ? { organizer: true } : {}) }));
    if (!row.attendees?.length) delete row.attendees;
    if (!row.recurrence?.length) delete row.recurrence;
    return row;
  }

  /** The dates of a series up to `to`, counted a day at a time from its rule. */
  dates(row: Row, to: number): { id: string; time: Row }[] {
    const zone = row.start.timeZone ?? this.zone, whole = Boolean(row.start.date), begins = timeOf(row.start);
    const first = row.start.date ?? dayIn(begins, zone);
    const rule = Object.fromEntries(String(row.recurrence[0]).replace("RRULE:", "").split(";").map((part) => part.split("=")));
    const [y, m, d] = first.split("-").map(Number), monday = Date.parse(first) - ((new Date(first).getUTCDay() + 6) % 7) * DAY;
    const every = Number(rule.INTERVAL ?? 1), by = rule.BYDAY?.split(","), found: { id: string; time: Row }[] = [];
    const until = rule.UNTIL && (rule.UNTIL.length === 8 ? Date.parse(rule.UNTIL.replace(/(\d{4})(\d\d)(\d\d)/, "$1-$2-$3")) + (whole ? 0 : DAY - 1) : Date.parse(rule.UNTIL.replace(/(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z/, "$1-$2-$3T$4:$5:$6Z")));
    for (let at = Date.parse(first), count = 0; at <= to + DAY && count < Number(rule.COUNT ?? Infinity); at += DAY) {
      const on = new Date(at), day = on.toISOString().slice(0, 10), months = (on.getUTCFullYear() - y) * 12 + on.getUTCMonth() + 1 - m, week = WEEK[on.getUTCDay()];
      const nth = /^(-?\d)([A-Z]{2})$/.exec(rule.BYDAY ?? "");
      const falls = rule.FREQ === "DAILY" ? ((at - Date.parse(first)) / DAY) % every === 0
        : rule.FREQ === "WEEKLY" ? Math.floor((at - monday) / (7 * DAY)) % every === 0 && (by ?? [WEEK[new Date(first).getUTCDay()]]).includes(week)
        : rule.FREQ === "MONTHLY" ? months % every === 0 && (nth ? week === nth[2] && (nth[1] === "-1" ? new Date(at + 7 * DAY).getUTCMonth() !== on.getUTCMonth() : Math.ceil(on.getUTCDate() / 7) === Number(nth[1])) : (rule.BYMONTHDAY?.split(",").map(Number) ?? [d]).includes(on.getUTCDate()))
        : months % (12 * every) === 0 && on.getUTCDate() === d;
      // Google counts the first date whether or not the rule names it.
      if (!falls && day !== first) continue;
      const start = whole ? at : sameTime(day, begins, zone);
      if (until && start > until) break;
      if (start > to) break;
      count++;
      found.push({ id: `${row.id}_${whole ? day.replaceAll("-", "") : stamp(start)}`, time: whole ? { date: day } : { dateTime: iso(start), timeZone: zone } });
    }
    return found;
  }

  private instance(row: Row, { id, time }: { id: string; time: Row }): Row {
    const own = this.rows.get(id);
    if (own) return own;
    const { recurrence: _, ...rest } = row, length = timeOf(row.end) - timeOf(row.start), end = timeOf(time) + length;
    return { ...rest, id, start: time, end: time.date ? { date: iso(end).slice(0, 10) } : { dateTime: iso(end), timeZone: time.timeZone }, recurringEventId: row.id, originalStartTime: time };
  }

  get(id: string): Row {
    if (this.down) throw fail(503, "Backend Error");
    const row = this.rows.get(id) ?? this.virtual(id);
    if (!row) throw fail(404, "Not Found");
    return structuredClone(row);
  }

  private virtual(id: string): Row | undefined {
    const [, series, date] = /^(.+)_(\d{8}(?:T\d{6}Z)?)$/.exec(id) ?? [];
    const row = this.rows.get(series ?? "");
    if (!row?.recurrence || row.status === "cancelled") return undefined;
    const one = this.dates(row, Date.parse(date.slice(0, 8).replace(/(\d{4})(\d\d)(\d\d)/, "$1-$2-$3")) + 2 * DAY).find((found) => found.id === id);
    return one && this.instance(row, one);
  }

  list({ timeMin, timeMax, singleEvents, iCalUID, showDeleted, query, q }: Row): Row {
    if (this.down) throw fail(503, "Backend Error");
    const from = timeMin ? Date.parse(timeMin) : -Infinity, to = timeMax ? Date.parse(timeMax) : from + 400 * DAY;
    const all = [...this.rows.values()].flatMap((row) => {
      if (!singleEvents) return [row];
      if (row.recurringEventId) return [];
      return row.recurrence ? (row.status === "cancelled" ? [] : this.dates(row, Number.isFinite(to) ? to : Date.now() + 400 * DAY).map((one) => this.instance(row, one))) : [row];
    });
    const words = String(query ?? q ?? "").toLowerCase().split(/\s+/).filter(Boolean);
    const items = all.filter((row) => (!iCalUID || row.iCalUID === iCalUID) && (showDeleted || row.status !== "cancelled") && (!singleEvents || (timeOf(row.end) > from && timeOf(row.start) < to))
      && words.every((word) => JSON.stringify([row.summary, row.location, row.organizer, row.attendees]).toLowerCase().includes(word)));
    return { items: structuredClone(items.sort((a, b) => timeOf(a.start) - timeOf(b.start))) };
  }

  private tell(kind: Email["kind"], to: Row[], row: Row, tells: boolean): void {
    if (tells) for (const { email } of to) if (email !== this.me) this.emails.push({ to: email, about: row.summary, kind });
  }

  /** One write, as it lands. */
  change({ method, event_id, body = {}, query_params }: Row): Row | undefined {
    const tells = query_params?.sendUpdates === "all";
    if (method === "POST") {
      if (body.id && this.rows.has(body.id)) throw fail(409, "The requested identifier already exists.");
      const row = this.add(structuredClone(body));
      this.tell("invite", row.attendees ?? [], row, tells);
      return row;
    }
    let row = this.rows.get(event_id);
    if (!row) {
      const made = this.virtual(event_id);
      if (!made) throw fail(404, "Not Found");
      this.rows.set(event_id, row = structuredClone(made));
    }
    if (method === "DELETE") {
      if (row.status === "cancelled") throw fail(410, "Resource has been deleted");
      row.status = "cancelled";
      this.tell("cancel", row.attendees ?? [], row, tells);
      this.touch(row);
      return undefined;
    }
    const was: Row[] = row.attendees ?? [], shifted = body.start && this.rows.has(row.id) && row.recurrence;
    for (const [key, value] of Object.entries(structuredClone(body))) row[key] = value && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries({ ...row[key], ...value }).filter(([, one]) => one !== null)) : value;
    this.touch(row);
    // Moving a series drops the dates that were changed by themselves.
    if (shifted) for (const [id, one] of this.rows) if (one.recurringEventId === row.id) this.rows.delete(id);
    const now: Row[] = row.attendees ?? [], emails = (rows: Row[]) => new Set(rows.map((one) => one.email));
    this.tell("invite", now.filter((one) => !emails(was).has(one.email)), row, tells);
    this.tell("cancel", was.filter((one) => !emails(now).has(one.email)), row, tells);
    this.tell("update", now.filter((one) => emails(was).has(one.email)), row, tells);
    return row;
  }

  batch({ operations }: Row): Row {
    this.writes.push(...structuredClone(operations));
    const how = this.next.shift() ?? "ok";
    if (how === "refuse") throw fail(403, "Forbidden");
    if (how === "lost") throw fail(504, "Gateway Timeout");
    const results = (operations as Row[]).map((one) => {
      try { return { op_id: one.op_id, status: 200, body: structuredClone(this.change(one)) }; } catch (error) { return { op_id: one.op_id, status: (error as Row).status, error: (error as Error).message }; }
    });
    if (how === "land-lost") throw fail(504, "Gateway Timeout");
    return { results };
  }

  run(tool: string, args: Row): Row {
    if (tool === "GOOGLECALENDAR_EVENTS_GET") return { response_data: this.get(args.event_id) };
    if (tool === "GOOGLECALENDAR_EVENTS_LIST") return this.list(args);
    if (tool === "GOOGLECALENDAR_BATCH_EVENTS") return this.batch(args);
    throw fail(400, `No ${tool} here`);
  }
}
