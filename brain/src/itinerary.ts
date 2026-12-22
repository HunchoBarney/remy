/**
 * Local itinerary reading: flights, rental cars, hotel stays and tickets, read from an email's own text
 * with no model and no network. Every fact keeps the words it came from, so a card never shows a time,
 * place or code that the email doesn't say. A segment without an exact date is dropped, never guessed.
 */

export type SegmentKind = "flight" | "car" | "hotel" | "event" | "appointment";

/** One thing on a trip, from one source. Times are epoch ms; an all-day span ends at the following midnight in `zone`. */
export interface Segment {
  kind: SegmentKind;
  /** The source item (a mail id, a calendar event id) the segment was read from. */
  source: string;
  title: string;
  start: number;
  end: number;
  all_day?: boolean;
  /** IANA zone the times are local to; absent when the email names no place Remy can place. */
  zone?: string;
  from?: string;
  to?: string;
  city?: string;
  country?: string;
  place?: string;
  flight?: string;
  check_in_hours?: number;
  return_zone?: string;
  company?: string;
  /** For an appointment, the provider named by "appointment with …" or "appointment at …", when the email names one. */
  provider?: string;
  confirmation?: string;
  /** False when the arrival or end time wasn't in the source, so the end is an estimate. */
  end_known: boolean;
  /** For an appointment, the last moment it can be cancelled when the email says. */
  cancel_by?: number;
  /** The verbatim words the start was read from. */
  quote: string;
}

type Airport = readonly [zone: string, city: string, country: string];
export const AIRPORTS: Record<string, Airport> = {
  YVR: ["America/Vancouver", "Vancouver", "CA"], YYJ: ["America/Vancouver", "Victoria", "CA"], YLW: ["America/Vancouver", "Kelowna", "CA"],
  YXX: ["America/Vancouver", "Abbotsford", "CA"], YYC: ["America/Edmonton", "Calgary", "CA"], YEG: ["America/Edmonton", "Edmonton", "CA"],
  YWG: ["America/Winnipeg", "Winnipeg", "CA"], YYZ: ["America/Toronto", "Toronto", "CA"], YTZ: ["America/Toronto", "Toronto", "CA"],
  YOW: ["America/Toronto", "Ottawa", "CA"], YUL: ["America/Toronto", "Montreal", "CA"], YHZ: ["America/Halifax", "Halifax", "CA"],
  SEA: ["America/Los_Angeles", "Seattle", "US"], PDX: ["America/Los_Angeles", "Portland", "US"], SFO: ["America/Los_Angeles", "San Francisco", "US"],
  OAK: ["America/Los_Angeles", "Oakland", "US"], SJC: ["America/Los_Angeles", "San Jose", "US"], LAX: ["America/Los_Angeles", "Los Angeles", "US"],
  SAN: ["America/Los_Angeles", "San Diego", "US"], SNA: ["America/Los_Angeles", "Orange County", "US"], LAS: ["America/Los_Angeles", "Las Vegas", "US"],
  BUR: ["America/Los_Angeles", "Burbank", "US"], SMF: ["America/Los_Angeles", "Sacramento", "US"], PSP: ["America/Los_Angeles", "Palm Springs", "US"],
  PHX: ["America/Phoenix", "Phoenix", "US"], DEN: ["America/Denver", "Denver", "US"], SLC: ["America/Denver", "Salt Lake City", "US"],
  DFW: ["America/Chicago", "Dallas", "US"], IAH: ["America/Chicago", "Houston", "US"], AUS: ["America/Chicago", "Austin", "US"],
  MSP: ["America/Chicago", "Minneapolis", "US"], ORD: ["America/Chicago", "Chicago", "US"], MSY: ["America/Chicago", "New Orleans", "US"],
  ATL: ["America/New_York", "Atlanta", "US"], MIA: ["America/New_York", "Miami", "US"], MCO: ["America/New_York", "Orlando", "US"],
  TPA: ["America/New_York", "Tampa", "US"], FLL: ["America/New_York", "Fort Lauderdale", "US"], BOS: ["America/New_York", "Boston", "US"],
  JFK: ["America/New_York", "New York", "US"], LGA: ["America/New_York", "New York", "US"], EWR: ["America/New_York", "Newark", "US"],
  IAD: ["America/New_York", "Washington", "US"], DCA: ["America/New_York", "Washington", "US"], CLT: ["America/New_York", "Charlotte", "US"],
  PHL: ["America/New_York", "Philadelphia", "US"], DTW: ["America/Detroit", "Detroit", "US"], HNL: ["Pacific/Honolulu", "Honolulu", "US"],
  OGG: ["Pacific/Honolulu", "Maui", "US"], ANC: ["America/Anchorage", "Anchorage", "US"], MEX: ["America/Mexico_City", "Mexico City", "MX"],
  CUN: ["America/Cancun", "Cancún", "MX"], PVR: ["America/Mexico_City", "Puerto Vallarta", "MX"], SJD: ["America/Mazatlan", "Los Cabos", "MX"],
  LHR: ["Europe/London", "London", "GB"], LGW: ["Europe/London", "London", "GB"], DUB: ["Europe/Dublin", "Dublin", "IE"],
  CDG: ["Europe/Paris", "Paris", "FR"], AMS: ["Europe/Amsterdam", "Amsterdam", "NL"], FRA: ["Europe/Berlin", "Frankfurt", "DE"],
  MUC: ["Europe/Berlin", "Munich", "DE"], ZRH: ["Europe/Zurich", "Zurich", "CH"], MAD: ["Europe/Madrid", "Madrid", "ES"],
  BCN: ["Europe/Madrid", "Barcelona", "ES"], LIS: ["Europe/Lisbon", "Lisbon", "PT"], FCO: ["Europe/Rome", "Rome", "IT"],
  IST: ["Europe/Istanbul", "Istanbul", "TR"], DXB: ["Asia/Dubai", "Dubai", "AE"], DOH: ["Asia/Qatar", "Doha", "QA"],
  DEL: ["Asia/Kolkata", "Delhi", "IN"], BOM: ["Asia/Kolkata", "Mumbai", "IN"], ATQ: ["Asia/Kolkata", "Amritsar", "IN"],
  NRT: ["Asia/Tokyo", "Tokyo", "JP"], HND: ["Asia/Tokyo", "Tokyo", "JP"], ICN: ["Asia/Seoul", "Seoul", "KR"],
  HKG: ["Asia/Hong_Kong", "Hong Kong", "HK"], TPE: ["Asia/Taipei", "Taipei", "TW"], SIN: ["Asia/Singapore", "Singapore", "SG"],
  BKK: ["Asia/Bangkok", "Bangkok", "TH"], MNL: ["Asia/Manila", "Manila", "PH"], SYD: ["Australia/Sydney", "Sydney", "AU"],
  MEL: ["Australia/Melbourne", "Melbourne", "AU"], AKL: ["Pacific/Auckland", "Auckland", "NZ"],
};

const DAY = 86_400_000;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MONTH = "(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\\.?";
const WEEKDAY = "(?:(Mon|Tue|Tues|Wed|Thu|Thur|Thurs|Fri|Sat|Sun)[a-z]*\\.?,?\\s+)?";
const DATE_PATTERNS: RegExp[] = [
  new RegExp(`\\b${WEEKDAY}${MONTH}\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?(?![\\d:])`, "gi"),
  new RegExp(`\\b${WEEKDAY}(\\d{1,2})(?:st|nd|rd|th)?\\s+${MONTH}(?:,?\\s+(\\d{4}))?(?![\\d:])`, "gi"),
  /\b()(\d{4})-(\d{2})-(\d{2})\b/g,
];
const TIME = /\b([01]?\d|2[0-3])[:.h]([0-5]\d)\s*(a\.?\s?m\.?|p\.?\s?m\.?)?(?![\d:])/gi;
const HOUR_TIME = /(?<![\d:.])\b(1[0-2]|0?[1-9])\s?(a\.?\s?m\b\.?|p\.?\s?m\b\.?)/gi;
const BOOKED = /\b(?:confirm(?:ed|ation)|itinerary|e-?ticket|booking|reservation|record locator|boarding pass|your (?:trip|flight|order|tickets?|stay|rental)|order (?:number|#)|tickets?)\b/i;
const CANCELLED = /\b(?:cancel(?:l)?ed|cancellation confirm\w*|refund (?:issued|processed)|has been refunded|voided)\b/i;
const STALE = /\b(?:original(?:ly)?|previous(?:ly)?|old|former|was scheduled|example)\b/i;
const AIRLINES: Record<string, string> = {
  AC: "Air Canada", WS: "WestJet", PD: "Porter", F8: "Flair", TS: "Air Transat", UA: "United", AA: "American", DL: "Delta",
  AS: "Alaska", WN: "Southwest", B6: "JetBlue", NK: "Spirit", F9: "Frontier", HA: "Hawaiian", BA: "British Airways",
  VS: "Virgin Atlantic", LH: "Lufthansa", AF: "Air France", KL: "KLM", LX: "Swiss", IB: "Iberia", TP: "TAP", EI: "Aer Lingus",
  TK: "Turkish Airlines", EK: "Emirates", QR: "Qatar Airways", EY: "Etihad", AI: "Air India", NH: "ANA", JL: "Japan Airlines",
  KE: "Korean Air", CX: "Cathay Pacific", SQ: "Singapore Airlines", QF: "Qantas", NZ: "Air New Zealand", AM: "Aeroméxico", Y4: "Volaris",
};
const FLIGHT_NO = new RegExp(`\\b(${Object.keys(AIRLINES).join("|")})\\s?(\\d{1,4})\\b`, "g");
const RENTALS = ["Hertz", "Avis", "Enterprise", "Budget", "National", "Alamo", "Sixt", "Thrifty", "Dollar", "Turo", "Fox Rent A Car"];
const CONFIRMATION = /\b(?:confirmation(?: number| code| #| no\.?)?|booking (?:reference|ref\.?|code|number)|record locator|reservation (?:number|code|#)|order (?:number|#))\s*(?:is\s*)?[:#]?\s*([A-Z0-9]{5,12})\b/i;

/** UTC instant of a wall-clock time in an IANA zone. */
export function zonedInstant(y: number, m: number, d: number, h: number, min: number, zone: string): number {
  const wall = Date.UTC(y, m - 1, d, h, min);
  const offsetAt = (at: number) => {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit",
      day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(at).map((x) => [x.type, x.value]));
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) - at;
  };
  return wall - offsetAt(wall - offsetAt(wall));
}

interface Found<T> { at: number; end: number; value: T; text: string }
interface Day { y: number; m: number; d: number }
const dayStamp = (day: Day) => Date.UTC(day.y, day.m - 1, day.d);

/** Every printed date, with the year filled from the email's own date when the text leaves it out; a wrong printed weekday drops it. */
export function datesIn(text: string, sentAt: number): Found<Day>[] {
  const found: Found<Day>[] = [];
  const sent = new Date(sentAt);
  for (const [n, pattern] of DATE_PATTERNS.entries()) {
    pattern.lastIndex = 0;
    for (const match of text.matchAll(pattern)) {
      let y: number, m: number, d: number;
      if (n === 2) [y, m, d] = [Number(match[2]), Number(match[3]), Number(match[4])];
      else {
        const monthWord = n === 0 ? match[2] : match[3];
        const dayWord = n === 0 ? match[3] : match[2];
        m = MONTHS.indexOf(monthWord.slice(0, 3).toLowerCase()) + 1;
        d = Number(dayWord);
        y = match[4] ? Number(match[4]) : sent.getUTCFullYear();
        if (!match[4] && Date.UTC(y, m - 1, d) < sentAt - 2 * DAY) y++;
      }
      const at = Date.UTC(y, m - 1, d);
      const check = new Date(at);
      if (!m || check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d) continue;
      const weekday = match[1]?.slice(0, 3).toLowerCase();
      if (weekday && ["sun", "mon", "tue", "wed", "thu", "fri", "sat"][check.getUTCDay()] !== weekday) continue;
      if (found.some((one) => match.index! < one.end && one.at < match.index! + match[0].length)) continue;
      found.push({ at: match.index!, end: match.index! + match[0].length, value: { y, m, d }, text: match[0].trim() });
    }
  }
  return found.sort((a, b) => a.at - b.at);
}

/** Every printed clock time as minutes after midnight; a 12-hour time needs a valid hour. */
export function timesIn(text: string): Found<number>[] {
  const found: Found<number>[] = [];
  TIME.lastIndex = 0;
  for (const match of text.matchAll(TIME)) {
    let hour = Number(match[1]);
    const half = match[3]?.toLowerCase().replace(/[^ap]/g, "");
    if (half) {
      if (hour < 1 || hour > 12) continue;
      hour = hour % 12 + (half === "p" ? 12 : 0);
    } else if (match[0].includes(".") || !match[0].includes(":") && !match[0].includes("h")) continue;
    found.push({ at: match.index!, end: match.index! + match[0].length, value: hour * 60 + Number(match[2]), text: match[0].trim() });
  }
  HOUR_TIME.lastIndex = 0;
  for (const match of text.matchAll(HOUR_TIME)) {
    const at = match.index!, end = at + match[0].length;
    if (found.some((one) => at < one.end && one.at < end)) continue;
    const half = match[2].toLowerCase().startsWith("p") ? 12 : 0;
    found.push({ at, end, value: (Number(match[1]) % 12 + half) * 60, text: match[0].trim() });
  }
  return found.sort((a, b) => a.at - b.at);
}

const plain = (text: string, cellBreak = "\n") => text.replace(/<\/t[dh]\b[^<>]*>/gi, cellBreak)
  .replace(/<(?:br|\/p|\/div|\/tr|\/li|\/h\d)[^<>]*>/gi, "\n").replace(/<[^<>]+>/g, " ")
  .replace(/&rarr;|&#8594;/g, "→").replace(/&nbsp;|&#160;/g, " ").replace(/&amp;/g, "&").replace(/[ \t]+/g, " ");
const instant = (day: Day, minutes: number, zone: string) => zonedInstant(day.y, day.m, day.d, Math.floor(minutes / 60), minutes % 60, zone);
const allDay = (day: Day, zone: string) => zonedInstant(day.y, day.m, day.d, 0, 0, zone);
const quote = (text: string, from: number, to: number) => text.slice(Math.max(0, from), Math.min(text.length, to)).replace(/\s+/g, " ").trim().slice(0, 240);

function confirmation(text: string): string | undefined {
  const code = CONFIRMATION.exec(text)?.[1];
  return code && /^[A-Z0-9]+$/.test(code) && (/\d/.test(code) || /^[A-Z]{6}$/.test(code)) ? code : undefined;
}

const ADMIN = "reserv|book|order|purchas|issu|transact|pay|receipt|creat|print|invoic|ticket|modif|chang|updat|cancel|generat|sent";
/** When something about the booking happened, not the trip: "Order date", "Purchased on", "Date of issue", "Ticketed". */
const STAMP = new RegExp(`\\b(?:${ADMIN})\\w*\\s+(?:date|time|timestamp|on|at|made|placed)\\b|\\bdate (?:and time )?of (?:${ADMIN})|^(?:reserved|booked|ordered|purchased|issued|paid|sent|created|printed|ticketed|invoiced|modified|changed|updated|cancell?ed|generated)$`, "i");
const LEG = /\b(?:depart|arriv|outbound|return|inbound|leav)/i;
const NOT_LEG = /\b(?:check[- ]?in|boarding|gate|expir|valid|until|deadline|due|refund|hold|after|before)\b/i;
const CELL = "\u2003";
const ARRIVAL = /\b(?:arriv|land)/i;

/** An arrival label on the value's own line or cell, or a bare one ("Arrival:") on the line above; "Arrive: New York" above a date names a place, not that date. */
function arrivalLabel(text: string, at: number): boolean {
  const label = labelBefore(text, at);
  if (!label || !ARRIVAL.test(label)) return false;
  const onLine = text.slice(text.lastIndexOf("\n", at - 1) + 1, at).trim() !== "";
  return onLine || /^(?:arriv\w*|land\w*)(?: (?:date|time|date and time))?$/i.test(label);
}

/** Whether the line at `at` sits in a forwarded mail's own header block: the run of non-blank lines around it holds a Forwarded/Original Message marker, or From: with Subject: or Sent:. */
function inHeaderBlock(text: string, at: number): boolean {
  const lines = text.split("\n");
  let row = text.slice(0, at).split("\n").length - 1;
  let first = row, last = row;
  while (first > 0 && lines[first - 1].trim()) first--;
  while (last + 1 < lines.length && lines[last + 1].trim()) last++;
  const block = lines.slice(first, last + 1);
  return block.some((line) => /forwarded message|original message/i.test(line))
    || block.some((line) => /^\s*From:/i.test(line)) && block.some((line) => /^\s*(?:Subject|Sent):/i.test(line));
}

/** The words a date or clock is printed under: its own cell or line, else the cell before it, else the line above. Text with digits is a value, not a label. */
function labelBefore(text: string, at: number): string | undefined {
  const start = text.lastIndexOf("\n", at - 1) + 1;
  const cells = (from: number, to: number) => text.slice(from, to).split(/[·|;\t\u2003]|\.\s|\s{2,}/).map((cell) => cell.trim());
  const words = (cell: string) => cell.split(/\s+/).reduce((tail, word) => /\d/.test(word) ? "" : tail ? tail + " " + word : word, "").replace(/[:\-–]\s*$/, "").trim();
  const line = cells(start, at);
  let label = words(line.at(-1)!);
  if (!line.at(-1)) {
    const column = line.length - 1;
    const above = start ? cells(text.lastIndexOf("\n", start - 2) + 1, start - 1) : [];
    const away = (cell: string) => { const tail = words(cell); return !/\d/.test(cell) || STAMP.test(tail) ? tail : ""; };
    const before = column ? away(line.at(-2)!) : "";
    const heading = (cell: string) => {
      const tail = away(cell);
      return /:\s*$/.test(cell) || STAMP.test(tail) || /^(?:(?:arriv|land|depart|leav|check[- ]?in|boarding|gate)\w*|date|day|time)(?: (?:date|time|opens|closes))?$/i.test(tail) ? tail : "";
    };
    label = before || (above.length > 1 ? away(above[column] ?? "") : column ? "" : heading(above[0] ?? ""));
  }
  return label && label.length <= 40 ? label : undefined;
}

/** A leg's date or clock is what is printed unlabeled or under the leg's own words; a booking timestamp, check-in or boarding time, or a forwarded Date header is not. */
const legEvidence = (text: string, at: number) => {
  const label = labelBefore(text, at);
  if (!label) return true;
  if (STAMP.test(label) || /^(?:original|previous|former|old|was)\b/i.test(label)) return false;
  if (LEG.test(label)) return true;
  if (/^date$/i.test(label) && inHeaderBlock(text, at)) return false;
  return !NOT_LEG.test(label);
};

function flights(text: string, source: string, sentAt: number): Segment[] {
  const printed = datesIn(text, sentAt);
  const purchases = printed.filter((day) => !legEvidence(text, day.at));
  const dates = printed.filter((day) => !purchases.includes(day));
  const after = (day: Found<Day>, time: Found<number>) => time.at >= day.end && time.at - day.end < 40
    && /^(?:[\s,]*(?:at\s*)?|[\s,.;]*time\s*:?\s*)$/i.test(text.slice(day.end, time.at));
  const clocks = timesIn(text);
  const range = (from: Found<number>, to: Found<number>) => from.end <= to.at && /^\s*(?:-|–|—|→|to)\s*$/i.test(text.slice(from.end, to.at));
  const evidence = clocks.filter((time) => legEvidence(text, time.at) && !purchases.some((day) => after(day, time)));
  const times = evidence.filter((time) => !clocks.some((one) => !evidence.includes(one) && range(one, time)));
  const rejected = clocks.filter((time) => !times.includes(time));
  const anchors: { at: number; end: number; from: string; to: string }[] = [];
  const pairs = [
    /\b([A-Z]{3})\s*(?:→|->|✈|›|>|–|—|-|to)\s*([A-Z]{3})\b/g,
    /\(([A-Z]{3})\)[^()]{0,80}?(?:→|->|–|—|-|\bto\b)[^()]{0,80}?\(([A-Z]{3})\)/g,
    /\b[Dd]epart(?:s|ing|ure)?\b\s*:?[^()\n]{0,60}?\(?\b([A-Z]{3})\b\)?[\s\S]{0,160}?\b[Aa]rriv(?:e|es|al|ing)\b\s*:?[^()\n]{0,60}?\(?\b([A-Z]{3})\b\)?/g,
  ];
  for (const pattern of pairs) {
    for (const match of text.matchAll(pattern)) {
      const [from, to] = [match[1], match[2]];
      if (from === to || !AIRPORTS[from] || !AIRPORTS[to]) continue;
      const at = match.index!, end = at + match[0].length;
      if (anchors.some((one) => at < one.end && one.at < end)) continue;
      anchors.push({ at, end, from, to });
    }
  }
  anchors.sort((a, b) => a.at - b.at);
  const startsLeg = (day: Found<Day>) => anchors.some((one) => one.at >= day.end && /^(?:,?\s*\d{4})?[\s,:;]*(?:[A-Z0-9]{2}\s?\d{1,4}\s+)?$/.test(text.slice(day.end, one.at)));
  const landing = new Set(dates.filter((day) => arrivalLabel(text, day.at)
    || (!startsLeg(day) && times.some((time) => time.end <= day.at && !time.text.endsWith(".") && /^[ ,]*(?:on )?$/i.test(text.slice(time.end, day.at)) && arrivalLabel(text, time.at)))));
  const arrives = (time: Found<number>) => arrivalLabel(text, time.at) || [...landing].some((day) => after(day, time));
  const numbers = [...text.matchAll(FLIGHT_NO)].filter((one) => !times.some((time) => one.index! >= time.at && one.index! < time.end));
  const claim = anchors.map((anchor, n) => {
    const previous = n ? anchors[n - 1].end : 0;
    const clocks = times.filter((one) => one.at >= previous && one.end <= anchor.at);
    const last = clocks.at(-1);
    const beforeRoute = last && /^\s*$/.test(text.slice(last.end, anchor.at))
      && dates.some((one) => one.at >= previous && one.end <= last.at && /^[\s,]*(?:at\s*)?$/i.test(text.slice(one.end, last.at)));
    const priorClock = n ? clocks.at(beforeRoute ? -2 : -1) : undefined;
    const floor = Math.max(priorClock?.end ?? previous, anchor.at - 200);
    const number = numbers.filter((one) => one.index! >= floor && one.index! < anchor.at).at(-1);
    const departure = times.find((one) => one.at >= anchor.at);
    if (!beforeRoute && departure && dates.some((one) => one.at >= anchor.at && one.end <= departure.at)) return number?.index ?? anchor.at;
    const date = dates.filter((one) => one.at >= floor && one.end <= anchor.at).at(-1);
    return Math.min(number?.index ?? anchor.at, date?.at ?? anchor.at);
  });
  const leads = new Set([...text.matchAll(/\bcheck[- ]?in opens ([1-9]\d?) hours? before departure\b/gi)].map((one) => Number(one[1])));
  const hours = leads.size === 1 ? [...leads][0] : undefined;
  const segments: Segment[] = [];
  for (const [n, anchor] of anchors.entries()) {
    const lo = claim[n];
    const hi = Math.min(n + 1 < anchors.length ? claim[n + 1] : text.length, anchor.end + 220);
    const window = text.slice(lo, hi);
    if (STALE.test(text.slice(Math.max(0, lo - 60), anchor.at))) continue;
    const clock = times.filter((one) => one.at >= lo && one.end <= hi).sort((a, b) => a.at - b.at);
    const leaves = clock.findIndex((one) => /\b(?:depart|leav)/i.test(labelBefore(text, one.at) ?? ""));
    const pair = clock.length > 1 && /^\s*(?:-|–|—|→|to)\s*$/i.test(text.slice(clock[0].end, clock[1].at));
    if (leaves > 0) clock.splice(0, leaves);
    else if (leaves < 0 && clock.length > 2) {
      if (!pair) continue;
      clock.splice(2);
    }
    if (!clock.length || arrives(clock[0])) continue;
    const near = dates.filter((one) => one.at >= lo && one.end <= hi && !landing.has(one));
    const date = near.filter((one) => one.end <= clock[0].at).at(-1) ?? near.find((one) => one.at >= clock[0].end);
    if (!date || leaves < 0 && !pair && rejected.some((one) => one.at >= Math.max(lo, date.end) && one.end <= clock[0].at)) continue;
    const fromZone = AIRPORTS[anchor.from][0];
    const [toZone, toCity, toCountry] = AIRPORTS[anchor.to];
    const start = instant(date.value, clock[0].value, fromZone);
    let end = clock[1] ? instant(date.value, clock[1].value, toZone) : NaN;
    const plus = /\+\s?([12])\b/.exec(text.slice(clock[1]?.end ?? hi, (clock[1]?.end ?? hi) + 6));
    if (clock[1] && (plus || end <= start)) {
      end = instant({ ...date.value, d: date.value.d + Number(plus?.[1] ?? 1) }, clock[1].value, toZone);
    }
    const endKnown = Number.isFinite(end) && end - start <= 20 * 3_600_000;
    const number = numbers.filter((one) => one.index! >= lo && one.index! < hi).sort((a, b) => Math.abs(a.index! - anchor.at) - Math.abs(b.index! - anchor.at))[0];
    if (!number && !/\bflight\b/i.test(window)) continue;
    const flight = number ? `${number[1]} ${number[2]}` : undefined;
    if (segments.some((one) => one.from === anchor.from && one.to === anchor.to && one.start === start)) continue;
    segments.push({
      kind: "flight", source, title: `Flight ${flight ? flight + " " : ""}${anchor.from} → ${anchor.to}`,
      start, end: endKnown ? end : start + 3_600_000, zone: fromZone, from: anchor.from, to: anchor.to, city: toCity, country: toCountry,
      ...(flight ? { flight, company: AIRLINES[number![1]] } : {}), end_known: endKnown,
      ...(hours ? { check_in_hours: hours } : {}),
      quote: quote(text, lo, Math.max(anchor.end, clock[Math.min(1, clock.length - 1)].end, date.end)),
    });
  }
  return segments;
}

const NAME = "([A-Z][\\w'’&.-]*(?:[ \\t](?:[A-Z][\\w'’&.-]*|at|by|of|the|on|&)){0,6})";
const label = (words: string) => new RegExp(`\\b(?:${words})\\s*(?:date|time|date and time)?\\s*(?::|on\\b|-|–)?\\s*`, "gi");
/** The day that follows a name in a sentence, which starts with a capital too: "with Dr. Maya Chen on January". */
const DAY_AFTER = new RegExp(`\\s+(?:on|at)(?:\\s+(?:Mon(?:day)?|Tue(?:s(?:day)?)?|Wed(?:nesday)?|Thu(?:r(?:s(?:day)?)?)?|Fri(?:day)?|Sat(?:urday)?|Sun(?:day)?|${MONTH})\\.?)+$`);
const trimName = (name: string | undefined) => name?.replace(DAY_AFTER, "").replace(/(?<!\b(?:Dr|St|Mr|Mrs|Ms|Mt|Jr|Sr|Ste|Ave))\.\s.*$/, "").replace(/\s+(?:on|at|by|of|the|&)$/i, "").trim() || undefined;
const NAMED_ZONES: Record<string, string> = { P: "America/Los_Angeles", M: "America/Denver", C: "America/Chicago", E: "America/New_York", A: "America/Halifax" };
/** The zone printed right after a clock time ("3:00 PM PST", "10 am (ET)"), when Remy knows it. */
const statedZone = (text: string, end: number | undefined) => {
  const named = end === undefined ? undefined : /^\s?\(?([PMCEA])[SD]?T\b|^\s?\(?(UTC|GMT)\b/.exec(text.slice(end, end + 8));
  return named?.[1] ? NAMED_ZONES[named[1]] : named?.[2] ? "UTC" : undefined;
};

/** The first date after one of the labels, and the time printed with it. */
function labelled(text: string, words: string, dates: Found<Day>[], times: Found<number>[]): { day: Found<Day>; minutes?: number; at: number; clockEnd?: number } | undefined {
  for (const match of text.matchAll(label(words))) {
    const after = match.index! + match[0].length;
    const day = dates.find((one) => one.at >= match.index! && one.at <= after + 40);
    if (!day) continue;
    const time = times.find((one) => one.at >= day.end - 1 && one.at <= day.end + 40);
    return { day, minutes: time?.value, at: match.index!, clockEnd: time?.end };
  }
}

function hotel(text: string, subject: string, source: string, sentAt: number, home: string): Segment | undefined {
  if (!/\b(?:hotel|inn|resort|suites?|lodge|airbnb|stay|check[- ]?in)\b/i.test(subject + " " + text)) return;
  const dates = datesIn(text, sentAt);
  const times = timesIn(text);
  const checkIn = labelled(text, "check[- ]?in|arrival|arriving", dates, times);
  const checkOut = labelled(text, "check[- ]?out|departure|departing", dates, times);
  if (!checkIn || !checkOut) return;
  const start = allDay(checkIn.day.value, home);
  const end = allDay(checkOut.day.value, home);
  if (end <= start || end - start > 60 * DAY) return;
  const place = trimName(new RegExp(`\\b(?:[Ss]tay at|[Rr]eservation at|[Bb]ooking at|[Ww]elcome to|[Ss]taying at)\\s+(?:the\\s+)?${NAME}`).exec(subject + "\n" + text)?.[1]);
  return {
    kind: "hotel", source, title: place ? `Stay at ${place}` : "Hotel stay", start, end, all_day: true, zone: home,
    ...(place ? { place } : {}), end_known: true, quote: quote(text, checkIn.at, checkOut.day.end),
  };
}

function rentalAirport(place: string | undefined): string | undefined {
  if (!place) return;
  const code = /\(([A-Z]{3})\)/.exec(place)?.[1] ?? /^([A-Z]{3})$/.exec(place)?.[1];
  return code && AIRPORTS[code] ? code : undefined;
}

function car(text: string, subject: string, source: string, sentAt: number, zone: string): Segment | undefined {
  const all = subject + " " + text;
  const company = RENTALS.find((name) => new RegExp(`\\b${name}\\b`).test(all));
  if (!/\b(?:rental|rent a car|your (?:car|vehicle)|vehicle)\b/i.test(all) && !company) return;
  const dates = datesIn(text, sentAt);
  const times = timesIn(text);
  const rentalTime = (words: string) => {
    const clockLabel = new RegExp(`^[\\s,.;-]*(?:(?:at|time|from|by|(?:${words}) time)\\s*:?\\s*)?$`, "i");
    for (const match of text.matchAll(label(`(?:${words})\\b(?!\\s+location)`))) {
      const after = match.index! + match[0].length;
      const day = dates.find((one) => one.at >= after && one.at <= after + 24 && /^(?:date and time|date|on)?[\s:,-]*$/i.test(text.slice(after, one.at)));
      if (!day) continue;
      const time = times.find((one) => one.at >= day.end && one.at - day.end <= 32
        && clockLabel.test(text.slice(day.end, one.at)));
      if (time) return { day, minutes: time.value, at: match.index!, clockEnd: time.end };
    }
  };
  const pick = rentalTime("pick[- ]?up");
  if (!pick) return;
  const drop = rentalTime("drop[- ]?off|return");
  const where = /\bpick[- ]?up (?:location|at|from)\s*:?\s*([^.;\n]{3,80}?)(?=\s+(?:drop|return|pick)\b|[.;\n]|$)/i.exec(text)?.[1]?.trim();
  const returnPlace = /\b(?:drop[- ]?off|return) location\b\s*:?\s*([^.;\n]*?)(?=\s+(?:drop|return|pick)\b|[.;\n]|$)/i.exec(text)?.[1]?.trim()
    ?? /\b(?:drop[- ]?off|return) (?:at|to)\s+(?!\d{1,2}[:.])([^.;\n]+)/i.exec(text)?.[1]?.trim();
  const from = rentalAirport(where);
  const to = returnPlace === undefined && !/\bone[- ]way\b/i.test(all) ? from : rentalAirport(returnPlace);
  const local = from ? AIRPORTS[from][0] : statedZone(text, pick.clockEnd) ?? zone;
  const returnZone = to ? AIRPORTS[to][0] : statedZone(text, drop?.clockEnd) ?? local;
  const start = instant(pick.day.value, pick.minutes, local);
  const end = drop ? instant(drop.day.value, drop.minutes, returnZone) : NaN;
  const known = Number.isFinite(end) && end > start && end - start <= 60 * DAY;
  return {
    kind: "car", source, title: `${company ?? "Rental car"} pick-up`, start, end: known ? end : start + 1_800_000, zone: local,
    ...(company ? { company } : {}), ...(where ? { place: where } : {}), from, to, end_known: known, return_zone: returnZone,
    quote: quote(text, pick.at, (drop?.day.end ?? pick.day.end) + 12),
  };
}

function ticketDetails(text: string, subject: string) {
  const all = subject + " " + text;
  if (!/\b(?:tickets?|admission|park pass|your order|order confirmed)\b/i.test(all) || /\b(?:boarding pass|flight)\b/i.test(subject)) return;
  if (/\b(?:unconfirmed|not (?:yet )?confirmed|pending confirmation)\b/i.test(all)) return;
  if (/\b(?:support|help\s?desk|service|incident|trouble) tickets?\b/i.test(all)) return;
  const desk = /\b(?:agent|technician|request|repair|assigned|status|priority|support|help\s?desk|case|incident|resolved?)\b/i.test(all);
  const named = !desk && /\b(?:[Tt]ickets|[Pp]asses|[Aa]dmission) (?:for|to)\s+(?:the\s+)?[A-Z]/.test(subject);
  if (!named && !/\b(?:admission|park (?:pass|tickets?)|venue|showtime|box office|mobile entry|doors open|(?:event|show|performance|visit) date|(?:event|show|performance)\s*:|order confirmed for [^.;\n]{1,80} at )/i.test(all)) return;
  const title = trimName(new RegExp(`\\b(?:[Tt]ickets?|[Pp]asses|[Aa]dmission) (?:for|to)\\s+(?:the\\s+)?${NAME}`).exec(subject)?.[1]
    ?? new RegExp(`\\b[Yy]our\\s+${NAME}\\s+(?:[Tt]ickets?|[Aa]dmission|[Pp]asses?)`).exec(subject)?.[1]
    ?? new RegExp(`\\b(?:Event|Show|Performance)\\s*:\\s*${NAME}`).exec(text)?.[1]);
  const venue = /\b(?:venue|location|where|park)\s*:\s*([^.;\n]{3,80}?)(?=\s+(?:date|time|when|valid|admission|tickets?|doors)\b|[.;\n]|$)/i.exec(text)?.[1]?.trim();
  if (title && !/^(?:Your|The|Order|My)$/.test(title)) return { title, ...(venue ? { place: venue } : {}) };
  if (!/\b(?:your (?:mobile )?tickets?|got the tickets|ticket confirmation)\b/i.test(subject)) return;
  const order = /\border confirmed for ([^.;\n]{1,80}?) at ([^.;\n]{1,80})$/i.exec(subject);
  return order ? { title: order[1], place: venue ?? order[2] } : { title: "Tickets", ...(venue ? { place: venue } : {}) };
}

function ticketDate(text: string, sentAt: number) {
  if (/\b(?:open[- ]dated?|undated|date\s*:?\s*(?:TBD|TBA|to be (?:announced|confirmed|determined)))\b/i.test(text)) return;
  const dates = datesIn(text, sentAt);
  const label = /(?:\b(?:event|show|performance|visit|admission)(?: date| starts?)?|\bvalid(?: from| on)?|\bwhen|(?:^|[.;\n])\s*(?:date|starts?))\s*(?:[:–-]|on\b)?\s*$/i;
  const labelled = dates.filter((day) => label.test(text.slice(0, day.at)));
  const standalone = dates.length === 1 && /(?:^|[.;])\s*$/.test(text.slice(0, dates[0].at));
  const day = labelled.length === 1 ? labelled[0] : standalone ? dates[0] : undefined;
  if (!day || /^\s*or\b/i.test(text.slice(day.end)) || /\b(?:choose|select|pick) (?:a |your )?(?:visit )?date\b/i.test(text)) return;
  const last = dates.find((one) => one.at >= day.end && one.at - day.end <= 12 && /^\s*(?:–|—|-|to|through|until)\s*$/i.test(text.slice(day.end, one.at)));
  if (last) {
    const span = dayStamp(last.value) - dayStamp(day.value);
    if (span < 0 || span >= 21 * DAY) return;
  }
  const time = timesIn(text).find((one) => one.at >= day.end && one.at <= day.end + 40
    && /^[\s,.;-]*(?:(?:at|time|starts?|showtime)\s*:?\s*)?$/i.test(text.slice(day.end, one.at)));
  return { day, last, time };
}

export function undatedTicket(mail: ReadableMail): { title: string; place?: string } | undefined {
  const text = plain(mail.body ?? mail.text);
  if (CANCELLED.test(mail.subject + " " + text.slice(0, 400)) || !BOOKED.test(mail.subject + " " + text)) return;
  const details = ticketDetails(text, mail.subject);
  if (details && !ticketDate(text, mail.at)) return details;
}

function tickets(text: string, subject: string, source: string, sentAt: number, home: string): Segment | undefined {
  const details = ticketDetails(text, subject);
  if (!details) return;
  const valid = ticketDate(text, sentAt);
  if (!valid) return;
  const { day, last, time } = valid;
  if (time && !last) {
    const local = statedZone(text, time.end) ?? home;
    const start = instant(day.value, time.value, local);
    return { kind: "event", source, ...details, start, end: start + 2 * 3_600_000, zone: local,
      end_known: false, quote: quote(text, day.at, time.end + 4) };
  }
  const start = allDay(day.value, home);
  const through = (last ?? day).value;
  const end = allDay({ ...through, d: through.d + 1 }, home);
  return { kind: "event", source, ...details, start, end, all_day: true, zone: home,
    end_known: true, quote: quote(text, day.at, (last ?? day).end) };
}

/** A subject line without its booking or account references, so a calendar title that others may see carries none. */
export function withoutReferences(line: string): string {
  return line
    .replace(/\b(?:ref(?:erence)?|conf(?:irmation)?|booking|appt|order|case|account|acct|member|patient|id)\b\.?\s*(?:#|no\.?|number|code|id)?\s*:?\s*#?[A-Za-z0-9-]*\d[A-Za-z0-9-]*/gi, "")
    .replace(/#\s*[A-Za-z0-9-]*\d[A-Za-z0-9-]*|\b(?=[A-Za-z0-9-]*\d)(?=[A-Za-z0-9-]*[A-Za-z])[A-Za-z0-9-]{5,}\b|\b\d{5,}\b/g, "")
    .replace(/\(\s*\)|\[\s*\]/g, "").replace(/\s*[-–|:,]\s*(?=[-–|:,]|$)/g, "").replace(/\s{2,}/g, " ").trim();
}

/** A subject line without the day and time it prints, which the card shows beside it. */
function undatedLine(line: string, sentAt: number): string {
  const spans = [...datesIn(line, sentAt), ...timesIn(line)].sort((a, b) => b.at - a.at);
  return spans.reduce((rest, one) => rest.slice(0, one.at).replace(/\s*(?:\b(?:on|at|for)|[,:–—-])?\s*$/i, "") + rest.slice(one.end), line).replace(/^[\s,:–—-]+|[\s,:–—-]+$/g, "");
}

/** What an appointment is called when the email names nobody it is with. */
export const appointmentTitle = (subject: string, sentAt: number) =>
  withoutReferences(undatedLine(subject.replace(/^(?:re|fwd?):\s*/i, ""), sentAt).replace(/\s*(?:is )?(?:confirmed|booked)\.?$/i, "")).slice(0, 80) || "Appointment";

function appointment(text: string, subject: string, source: string, sentAt: number, home: string): Segment | undefined {
  const all = subject + " " + text;
  if (!/\bappointments?\b|\b(?:your )?visit (?:is )?(?:confirmed|booked|scheduled)\b|\bservice (?:appointment|booking)\b/i.test(all)) return;
  if (!/\b(?:confirm(?:ed|ation)|booked|scheduled|reminder|see you)\b/i.test(all)) return;
  const dates = datesIn(text, sentAt);
  const times = timesIn(text);
  const at = labelled(text, "appointment|date|when|on|for|scheduled for", dates, times);
  const when = at?.minutes !== undefined ? at : dates.map((day) => {
    const time = times.find((one) => one.at >= day.end - 1 && one.at <= day.end + 40);
    return { day, at: day.at, minutes: time?.value, clockEnd: time?.end };
  }).find((one) => one.minutes !== undefined);
  if (!when || when.minutes === undefined) return;
  const who = trimName(new RegExp(`\\b[Aa]ppointment (?:with|at)\\s+(?:the\\s+)?${NAME}`).exec(subject + "\n" + text)?.[1]);
  const title = who ? `Appointment with ${who}` : appointmentTitle(subject, sentAt);
  const place = /\b(?:location|address|where|clinic|office)\s*:\s*([^;\n]{3,100}?)(?=\s+(?:date|time|when|phone|please|to cancel)\b|[;\n]|\.\s|$)/i.exec(text)?.[1]?.trim();
  const zone = statedZone(text, when.clockEnd) ?? home;
  const start = instant(when.day.value, when.minutes, zone);
  const duration = /\b(\d{2,3})[- ]?min(?:ute)?s?\b/i.exec(text);
  const minutes = duration ? Math.min(240, Number(duration[1])) : 0;
  const cancel = /\bcancel(?:l?ations?)?\b[^.]{0,60}?\b(\d{1,3})\s*(hours?|days?)\b/i.exec(text);
  return { kind: "appointment", source, title, start, end: start + (minutes || 60) * 60_000, zone, ...(place ? { place } : {}), ...(who ? { provider: who } : {}),
    end_known: minutes > 0, quote: quote(text, when.at, when.day.end + 14),
    ...(cancel ? { cancel_by: start - Number(cancel[1]) * (cancel[2].startsWith("day") ? DAY : 3_600_000) } : {}) };
}

/** A bill, renewal or other due date stated in an email, with its amount when the email prints one next to it. */
export interface DueNotice { type: "bill" | "renewal"; title: string; due: number; amount?: string; autopay?: boolean; quote: string; provider?: string }

export function readDue(mail: ReadableMail & { from?: string }, home: string): DueNotice | undefined {
  const text = plain(mail.body ?? mail.text);
  const all = mail.subject + " " + text;
  const renewal = /\b(?:renews?|renewal|auto-?renew\w*|(?:free )?trial (?:ends?|ending|expires?)|subscription (?:will )?(?:renew|end))\b/i.test(all);
  if (!renewal && !/\b(?:bill|statement|invoice|amount due|payment (?:is )?due|balance due|minimum payment)\b/i.test(all)) return;
  if (/\b(?:payment (?:received|processed|successful)|thank you for your payment|paid in full|already paid|receipt for your payment)\b/i.test(all)) return;
  const dates = datesIn(text, mail.at);
  const payment = /\b(?:due(?: date)?|payment date|pay by)\s*:?\s*(?:(?:(?:CA|US)?[$€£]\s?[\d,.]+|[\d,.]+ (?:USD|CAD|EUR|GBP))\s+by\s+|(?:by|on|is)\s+)?$/i;
  const renew = /\b(?:renews?|renewal(?: date)?|trial ends?|ends?|expires?|will be charged)\s*:?\s*(?:(?:on|by|is)\s+)?$/i;
  const deadlines = dates.flatMap((day) => {
    const before = text.slice(0, day.at);
    const match = (renewal && renew.exec(before)) || payment.exec(before);
    return match ? [{ day, at: match.index }] : [];
  });
  const found = deadlines[0];
  if (!found || /^\s*(?:or|through|until)\b/i.test(text.slice(found.day.end))
    || deadlines.some(({ day }) => dayStamp(day.value) !== dayStamp(found.day.value))) return;
  const due = zonedInstant(found.day.value.y, found.day.value.m, found.day.value.d, 9, 0, home);
  const near = text.slice(Math.max(0, found.at - 120), found.day.end + 60);
  const amount = /(?:[$€£]|CA\$|US\$)\s?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{2})?(?![\d,.]?\d)|\b(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}\s?(?:USD|CAD|EUR|GBP)\b/.exec(near)?.[0];
  const auto = /\bauto-?pay(?:ment)?\s+(?:is\s+)?(on|off|enabled|disabled|set up|not set up)\b/i.exec(all)?.[1]?.toLowerCase();
  const who = mail.from?.trim() || mail.subject.slice(0, 40);
  return {
    type: renewal ? "renewal" : "bill", title: renewal ? `${who} renews` : `Pay ${who} bill`, due, ...(mail.from?.trim() ? { provider: mail.from.trim() } : {}),
    ...(amount ? { amount } : {}), ...(auto ? { autopay: auto === "on" || auto === "enabled" || auto === "set up" } : {}),
    quote: quote(text, found.at, found.day.end),
  };
}

export interface ReadableMail { id: string; subject: string; text: string; body?: string; at: number }

/**
 * Every trip segment one email states. Flight and rental times are local to their airports; a car falls back to its pick-up airport,
 * else the flight's destination in the same email, else `home`; all-day stays and tickets are dates in `home`,
 * the person's own zone, which is how both calendars store all-day events.
 */
export function readItinerary(mail: ReadableMail, home: string): Segment[] {
  const body = mail.body ?? mail.text;
  const text = plain(body);
  const head = mail.subject + " " + text.slice(0, 400);
  if (CANCELLED.test(head) || !BOOKED.test(mail.subject + " " + text)) return [];
  const code = confirmation(text) ?? confirmation(mail.subject);
  const air = flights(/<\/t[dh]\b/i.test(body) ? plain(body, CELL) : text, mail.id, mail.at);
  const there = air[0] ? AIRPORTS[air[0].to!][0] : home;
  const found: Segment[] = [...air, ...[hotel(text, mail.subject, mail.id, mail.at, home), car(text, mail.subject, mail.id, mail.at, there)]
    .filter((one): one is Segment => Boolean(one))];
  if (!found.length) {
    const event = appointment(text, mail.subject, mail.id, mail.at, home) ?? tickets(text, mail.subject, mail.id, mail.at, home);
    if (event) found.push(event);
  }
  return found.map((one) => code ? { ...one, confirmation: code } : one);
}
