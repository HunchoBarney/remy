/**
 * Typed cards: what an email (or a calendar item, or any other source that yields segments) means for the person,
 * shown as the facts that matter for its type and a short checklist that one yes performs. A card never sends,
 * pays or deletes; its steps only add calendar events and to-dos, each undoable from the card.
 */
import { AIRPORTS, type DueNotice, type Segment } from "./itinerary.ts";
import { hasForecastPacking, type MailFact } from "./mail-research.ts";

export type CardType = "trip" | "flight" | "car" | "hotel" | "event" | "appointment" | "bill" | "renewal";
export interface CardFact { label: string; value: string; quote?: string; url?: string }
/**
 * What a yes writes names the trip, the place and the provider, as the card shows them; amounts, email links and cited sources
 * are left out, since the calendar or list may be shared, and `exact` holds them for when the person includes them.
 */
export interface CardEvent { title: string; start: number; end: number; all_day?: boolean; place?: string; notes?: string }
export interface CardTask { title: string; due?: number; due_all_day?: boolean; notes?: string; exact?: { title?: string; notes?: string } }
const UNIT = String.raw`(?:suite|ste|unit|apt|apartment|floor|fl|room|rm|building|bldg)\.?\s+[A-Za-z]?\d{1,4}[A-Za-z]?`;
const UNIT_PART = new RegExp(`^${UNIT}$`, "i");
const cased = (words: string[]) => words.flatMap((word) => [word, word.toUpperCase()]).join("|");
const SUFFIX = cased(["St", "Street", "Ave", "Avenue", "Rd", "Road", "Blvd", "Boulevard", "Dr", "Drive", "Ln", "Lane", "Way", "Pl", "Place", "Ct", "Court", "Pkwy", "Parkway",
  "Hwy", "Highway", "Ter", "Terrace", "Cir", "Circle", "Sq", "Square", "Trl", "Trail", "Mews", "Close", "Crescent", "Cres", "Plaza", "Loop", "Pike"]);
const UNIT_WORD = cased(["Suite", "Ste", "Unit", "Apt", "Apartment", "Floor", "Fl", "Room", "Rm", "Building", "Bldg"]);
/** A street address as one comma part: a number, up to four capitalised name words, a street suffix, and an optional unit. */
const STREET = new RegExp(String.raw`^\d{1,6}[A-Za-z]?(?:-\d{1,4})?\s+(?:(?:\p{Lu}[\p{L}.'-]*|\d{1,3}(?:st|nd|rd|th))\s+){1,4}(?:${SUFFIX})\.?(?:\s+[NSEW]{1,2})?(?:\s+(?:${UNIT_WORD})\.?\s+[A-Za-z]?\d{1,4}[A-Za-z]?)?$`, "u");
/** A word of a place's name: capitalised, a connector, or a bracketed code such as "(SFO)". Instructions in ordinary words are not names. */
const NAME_WORD = /^(?:\p{Lu}[\p{L}.'’&\/-]*|\([A-Z]{2,4}\)|of|the|and|at|de|la|le|du|des|del|da|di|van|von|on|in|by|&|-)$/u;
const CITY = String.raw`\p{Lu}[\p{L} .'-]*\s`;
/** Each US state's three-digit ZIP prefixes, so a number shaped like a ZIP, such as "ID 84213", is not taken for one. */
const ZIP3: Record<string, [number, number][]> = {
  AL: [[350, 369]], AK: [[995, 999]], AZ: [[850, 865]], AR: [[716, 729]], CA: [[900, 961]], CO: [[800, 816]], CT: [[60, 69]], DE: [[197, 199]],
  DC: [[200, 205], [569, 569]], FL: [[320, 349]], GA: [[300, 319], [398, 399]], HI: [[967, 968]], ID: [[832, 838]], IL: [[600, 629]], IN: [[460, 479]],
  IA: [[500, 528]], KS: [[660, 679]], KY: [[400, 427]], LA: [[700, 714]], ME: [[39, 49]], MD: [[206, 219]], MA: [[10, 27]], MI: [[480, 499]],
  MN: [[550, 567]], MS: [[386, 397]], MO: [[630, 658]], MT: [[590, 599]], NE: [[680, 693]], NV: [[889, 898]], NH: [[30, 38]], NJ: [[70, 89]],
  NM: [[870, 884]], NY: [[5, 5], [63, 63], [100, 149]], NC: [[270, 289]], ND: [[580, 588]], OH: [[430, 459]], OK: [[730, 749]], OR: [[970, 979]],
  PA: [[150, 196]], PR: [[6, 9]], RI: [[28, 29]], SC: [[290, 299]], SD: [[570, 577]], TN: [[370, 385]], TX: [[733, 733], [750, 799], [885, 885]],
  UT: [[840, 847]], VT: [[50, 59]], VA: [[201, 201], [220, 246]], WA: [[980, 994]], WV: [[247, 268]], WI: [[530, 549]], WY: [[820, 831]],
};
/** The first digit of each Australian state's postcodes. */
const POSTCODE_FIRST: Record<string, string> = { NSW: "12", ACT: "02", VIC: "38", QLD: "49", SA: "5", WA: "6", TAS: "7", NT: "0" };

/** A US state and ZIP, or a Canadian province and code, as the comma part after a city. */
function regionCode(part: string): boolean {
  const us = /^([A-Z]{2})\s+(\d{3})\d{2}(?:-\d{4})?$/.exec(part);
  if (us) return ZIP3[us[1]]?.some(([lo, hi]) => Number(us[2]) >= lo && Number(us[2]) <= hi) ?? false;
  return /^(?:AB|BC|MB|NB|NL|NS|NT|NU|ON|PE|QC|SK|YT)\s+[A-Z]\d[A-Z]\s?\d[A-Z]\d$/.test(part);
}

/** A city with its Australian or UK postcode, as one comma part. */
function cityCode(part: string): boolean {
  const au = new RegExp(String.raw`^${CITY}(NSW|ACT|VIC|QLD|SA|WA|TAS|NT)\s+(\d)\d{3}$`, "u").exec(part);
  if (au) return POSTCODE_FIRST[au[1]].includes(au[2]);
  return new RegExp(String.raw`^${CITY}[A-Z]{1,2}\d[A-Z\d]?\s\d[A-Z]{2}$`, "u").test(part);
}

const COUNTRY = /^(?:USA|US|United States|Canada|Australia|UK|United Kingdom|England|Scotland|Wales|Ireland)$/;
const named = (part: string | undefined) => Boolean(part) && !/[0-9]/.test(part!) && part!.split(/\s+/).every((word) => NAME_WORD.test(word));

/**
 * A place from an email as a calendar may show it: only the parts recognised as a place's name and its address, in order —
 * a name, a unit, the street, a unit, the city with its state and postal code, the country. Other words are left out, and a
 * place with entry or access instructions, codes, meeting links, phone numbers or any other figures is never written.
 */
export function shownPlace(place: string | undefined): string | undefined {
  const line = place?.trim();
  if (!line || line.length > 100) return;
  if (/\b(?:code|pin|password|passcode|buzz(?:er)?|gate|door|entry|enter|entrance|access|key|keypad|lock ?box|intercom|ring|call|text|phone|tel|ext)\b|[#*]\s*\d|\(\d{3}\)/i.test(line)) return;
  if (!/^[\p{L}0-9 .,'&()\/-]+$/u.test(line) || !shownName(line.replace(/[0-9]/g, ""), 100)) return;
  const parts = line.split(",").map((part) => part.trim().replace(/\.$/, ""));
  const out: string[] = [];
  let i = 0;
  const take = (n = 1) => { out.push(...parts.slice(i, i + n)); i += n; };
  if (named(parts[0])) take();
  if (UNIT_PART.test(parts[i] ?? "") && STREET.test(parts[i + 1] ?? "")) take();
  if (STREET.test(parts[i] ?? "")) {
    take();
    if (UNIT_PART.test(parts[i] ?? "")) take();
    const coded = named(parts[i]) && regionCode(parts[i + 1] ?? "") ? (take(2), true) : cityCode(parts[i] ?? "") ? (take(), true) : false;
    if (coded && COUNTRY.test(parts[i] ?? "")) take();
  }
  if (!out.length || parts.slice(i).some((part) => /[0-9]/.test(part))) return;
  return out.join(", ");
}
/**
 * Whether a name from an email (a provider, a hotel, an event, an appointment) may go in a shared calendar or list as written:
 * no figures, money, codes, addresses, links, contact or account words. Anything else is written as its generic kind.
 */
export function shownName(name: string, longest = 60): boolean {
  return name.length <= longest && !/[$€£¥₹#@]|:\/\/|\bwww\.|\.[a-z]{2,}\b|\d|\b[a-z]{3}-[a-z]{4}-[a-z]{3}\b|\b(?:dollars?|cents?|bucks|combo|combination|keycode|pw|zoom|teams|meet|webex|skype|doxy|telehealth|video|virtual|online|meeting|dial|join|balance|owed|owing|amount|overdue|past due|account|acct|statement|invoice|ref|usd|cad|eur|gbp|copay|co-pay|fee|deposit|charge|paid|order|confirmation|booking|reservation number|section|seat|row|code|pin|password|passcode|wifi|wi-fi|gate|door|keypad|lock ?box|call|phone|text|due)\b/i.test(name);
}

function shown(name: string | undefined, generic: string): string {
  return name && shownName(name) ? name : generic;
}
/** One thing one yes would do; \`checked\` is the preselection the person can change. */
export interface CardStep {
  id: string; kind: "event" | "task"; label: string; detail?: string; checked: boolean;
  events?: CardEvent[]; task?: CardTask; sources?: { url: string }[];
}
export interface TypedCard {
  version: 1;
  type: CardType;
  title: string;
  subtitle?: string;
  facts: CardFact[];
  steps: CardStep[];
  /** The source items behind the card, so later mail about the same trip can be matched. */
  sources: string[];
  /** When the last part of it ends; the card isn't shown after this. */
  ends_at: number;
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** A segment joins a trip that ends no more than this before it starts. */
const TRIP_GAP = 36 * HOUR;
const TYPES: Record<Segment["kind"], CardType> = { flight: "flight", car: "car", hotel: "hotel", event: "event", appointment: "appointment" };

const parts = (at: number, zone: string, options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-US", { timeZone: zone, ...options }).format(at);
export const clock = (at: number, zone: string) => parts(at, zone, { hour: "numeric", minute: "2-digit" }).replace(/\s?([AP])M$/, (_, half: string) => `${half === "A" ? " am" : " pm"}`);
export const weekday = (at: number, zone: string) => parts(at, zone, { weekday: "short" });
export const day = (at: number, zone: string) => parts(at, zone, { weekday: "short", month: "short", day: "numeric" });
const shortDay = (at: number, zone: string) => parts(at, zone, { month: "short", day: "numeric" });
const dayKey = (at: number, zone: string) => new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
/** "Dec 18 – 21", or "Dec 30 – Jan 2", for an all-day span whose end is the following midnight. */
export function span(start: number, end: number, zone: string): string {
  const last = end - 1;
  if (dayKey(start, zone) === dayKey(last, zone)) return day(start, zone);
  const sameMonth = parts(start, zone, { month: "short" }) === parts(last, zone, { month: "short" });
  return `${shortDay(start, zone)} – ${sameMonth ? parts(last, zone, { day: "numeric" }) : shortDay(last, zone)}`;
}
const nights = (start: number, end: number) => Math.max(1, Math.round((end - start) / DAY));
const stepId = (...keys: (string | number)[]) => keys.join(":").replace(/[^\w:@.-]/g, "_").slice(0, 160);

/** Segments in trips: each joins the previous trip if it starts within a day and a half of its end, or is the flight home. */
export function groupTrips(segments: Segment[]): Segment[][] {
  const trips: Segment[][] = [];
  for (const segment of [...segments].sort((a, b) => a.start - b.start)) {
    const trip = trips.at(-1);
    const end = trip ? Math.max(...trip.map((one) => one.end)) : 0;
    const outbound = trip?.find((one) => one.kind === "flight");
    const home = segment.kind === "flight" && outbound && segment.to === outbound.from && segment.start - outbound.start <= 30 * DAY;
    if (trip && (segment.start <= end + TRIP_GAP || home)) trip.push(segment);
    else trips.push([segment]);
  }
  return trips.map((trip) => trip.filter((one, n) => !trip.slice(0, n).some((other) => other.kind === one.kind && other.start === one.start
    && other.title.toLowerCase() === one.title.toLowerCase())));
}

function fact(segment: Segment, home: string): CardFact {
  const zone = segment.zone ?? home;
  if (segment.kind === "flight") {
    const arrive = segment.end_known ? `, ${segment.to} ${clock(segment.end, AIRPORTS[segment.to!]?.[0] ?? zone)}` : `, ${segment.to}`;
    return { label: "Flight", value: `${segment.flight ? segment.flight + " · " : ""}${segment.from} ${clock(segment.start, zone)} →${arrive.slice(1)} · ${day(segment.start, zone)}`, quote: segment.quote };
  }
  if (segment.kind === "hotel") {
    return { label: "Hotel", value: `${segment.place ?? "Hotel"} · ${span(segment.start, segment.end, home)} · ${nights(segment.start, segment.end)} night${nights(segment.start, segment.end) === 1 ? "" : "s"}`, quote: segment.quote };
  }
  if (segment.kind === "car") {
    const back = segment.end_known ? `; return ${day(segment.end, zone)} ${clock(segment.end, zone)}` : "";
    return { label: "Car", value: `${segment.company ?? "Rental car"} · pick up ${day(segment.start, zone)} ${clock(segment.start, zone)}${segment.place ? ", " + segment.place : ""}${back}`, quote: segment.quote };
  }
  const when = segment.all_day ? span(segment.start, segment.end, home) : `${day(segment.start, zone)} ${clock(segment.start, zone)}`;
  return { label: "Tickets", value: `${segment.title} · ${when}${segment.place ? " · " + segment.place : ""}`, quote: segment.quote };
}

function headline(trip: Segment[], home: string): string {
  const flight = trip.find((one) => one.kind === "flight");
  if (flight) return `Flight to ${flight.to}, ${weekday(flight.start, flight.zone!)} ${clock(flight.start, flight.zone!)}`;
  const first = trip[0];
  const zone = first.zone ?? home;
  if (first.kind === "hotel") return `${first.title}, ${span(first.start, first.end, home)}`;
  if (first.kind === "car") return `${first.title}, ${weekday(first.start, zone)} ${clock(first.start, zone)}`;
  return first.all_day ? `${first.title}, ${span(first.start, first.end, home)}` : `${first.title}, ${weekday(first.start, zone)} ${clock(first.start, zone)}`;
}

function countries(trip: Segment[]): Set<string> {
  return new Set(trip.flatMap((one) => one.kind === "flight" ? [AIRPORTS[one.from!]?.[2], AIRPORTS[one.to!]?.[2]] : []).filter((one): one is string => Boolean(one)));
}

/** A trip's facts, the facts' sources, and the steps one yes performs. \`sourced\` is cited research; uncited facts are never used. */
export function tripCard(trip: Segment[], now: number, home: string, sourced: MailFact[] = [], checkInAt?: number): TypedCard | undefined {
  const ends = Math.max(...trip.map((one) => one.end));
  if (!trip.length || ends <= now) return;
  const flights = trip.filter((one) => one.kind === "flight");
  const first = flights[0];
  const kinds = new Set(trip.map((one) => one.kind));
  const type: CardType = kinds.size > 1 || flights.length > 1 ? "trip" : TYPES[trip[0].kind];
  const order = (one: Segment) => one.all_day ? one.start + 15 * HOUR : one.start;
  const ordered = [...trip].sort((a, b) => order(a) - order(b));
  const facts: CardFact[] = ordered.map((one) => fact(one, home));
  const codes = [...new Map(ordered.flatMap((one) => one.confirmation ? [[one.confirmation, one.kind === "event" ? "tickets" : one.kind] as const] : [])).entries()];
  if (codes.length) facts.push({ label: "Confirmation", value: codes.map(([code, kind]) => codes.length > 1 ? code + " (" + kind + ")" : code).join(" · ") });
  const cited = sourced.filter((one) => one.sources.some((source) => /^https:\/\//.test(source.url)));
  const start = Math.min(...trip.map((one) => one.start));
  const firstDay = dayKey(start, home), lastDay = dayKey(ends - 1, home);
  const weather = cited.find((one) => hasForecastPacking(one.text, firstDay, lastDay));
  if (weather) facts.push({ label: "Weather", value: weather.text, url: weather.sources[0].url });
  const steps: CardStep[] = [];
  const future = trip.filter((one) => one.start > now);
  const add = (kind: Segment["kind"], label: (n: number) => string, events: (one: Segment) => CardEvent[]) => {
    const list = future.filter((one) => one.kind === kind);
    if (list.length) steps.push({ id: stepId("cal", kind, list[0].start), kind: "event", label: label(list.length), checked: true, events: list.flatMap(events),
      detail: list.map((one) => fact(one, home).value.split(" · ")[0]).join(", ") });
  };
  const note = (one: Segment) => [one.end_known ? "" : "End time not in the email.", "Added by Remy from your email."].filter(Boolean).join("\n");
  add("flight", (n) => n === 1 ? "Add the flight to your calendar" : `Add ${n} flights to your calendar`,
    (one) => [{ title: one.title, start: one.start, end: one.end, place: AIRPORTS[one.from!] ? `${AIRPORTS[one.from!][1]} (${one.from})` : undefined, notes: note(one) }]);
  add("hotel", () => "Add the hotel stay", (one) => [{ title: shown(one.title, "Hotel stay"), start: one.start, end: one.end, all_day: true, place: shownPlace(one.place), notes: note(one) }]);
  add("car", () => "Add car pick-up and return", (one) => [
    { title: `Pick up ${shown(one.company, "rental")} car`, start: one.start, end: one.start + 30 * 60_000, place: shownPlace(one.place), notes: note(one) },
    ...(one.end_known ? [{ title: `Return ${shown(one.company, "rental")} car`, start: one.end, end: one.end + 30 * 60_000, place: shownPlace(one.place), notes: note(one) }] : []),
  ]);
  add("event", (n) => n === 1 ? `Add ${future.find((one) => one.kind === "event")!.title} to your calendar` : `Add ${n} events to your calendar`,
    (one) => [{ title: shown(one.title, "Event"), start: one.start, end: one.end, ...(one.all_day ? { all_day: true } : {}), place: shownPlace(one.place), notes: note(one) }]);
  const abroad = countries(trip).size > 1;
  if (first && first.start > now) {
    const zone = first.zone!;
    const checkIn = checkInAt && checkInAt > now && checkInAt < first.start ? checkInAt : first.start - DAY;
    if (checkIn > now) steps.push({ id: stepId("checkin", first.start), kind: "task", label: "Check-in reminder", checked: true,
      detail: `${weekday(checkIn, home)} ${clock(checkIn, home)}${checkInAt === checkIn ? ", when check-in opens" : ", 24 h before departure"}`,
      task: { title: `Check in for ${first.flight ?? "your flight"} to ${first.to}`, due: checkIn } });
    const lead = abroad ? 3 * HOUR : 2 * HOUR;
    const leave = first.start - lead;
    if (leave > now) steps.push({ id: stepId("leave", first.start), kind: "task", label: "Leave-by reminder", checked: true,
      detail: `${weekday(leave, zone)} ${clock(leave, zone)}, ${lead / HOUR} h before ${abroad ? "an international" : "a"} flight`,
      task: { title: `Leave for ${AIRPORTS[first.from!]?.[1] ?? first.from} airport (${first.flight ?? "flight"} at ${clock(first.start, zone)})`, due: leave } });
  }
  if (first || kinds.has("hotel")) {
    const stay = nights(start, ends);
    const place = first ? AIRPORTS[first.to!]?.[1] ?? first.to : shownPlace(trip.find((one) => one.kind === "hotel")?.place);
    const list = [abroad ? "Passport" : "Photo ID", "Phone charger", "Medications", `Clothes for ${stay} night${stay === 1 ? "" : "s"}`, "Toiletries"];
    const packBy = Math.max(now + HOUR, start - DAY);
    steps.push({ id: stepId("pack", start), kind: "task", label: "Packing list", checked: true, detail: list.join(", ") + (weather ? ", plus the weather tip" : ""),
      task: { title: `Pack for ${place ?? "the trip"}`, due: packBy, notes: list.map((one) => "• " + one).join("\n"),
        ...(weather ? { exact: { notes: [...list.map((one) => "• " + one), ...(weather ? [`• ${weather.text} (${weather.sources[0].url})`] : [])].join("\n") } } : {}) },
      ...(weather ? { sources: [{ url: weather.sources[0].url }] } : {}) });
  }
  const documents = cited.filter((one) => one !== weather && /\b(?:passport|visa|eTA|ESTA|entry|ID|identification|documents?)\b/i.test(one.text));
  if (documents.length) {
    steps.push({ id: stepId("docs", start), kind: "task", label: "Documents to check", checked: true, detail: documents.map((one) => one.text).join(" "),
      task: { title: "Check travel documents", due: Math.max(now + HOUR, start - 7 * DAY), exact: { notes: documents.map((one) => `• ${one.text} (${one.sources[0].url})`).join("\n") } },
      sources: documents.flatMap((one) => one.sources.slice(0, 1)) });
  }
  if (!steps.length) return;
  const where = first ? AIRPORTS[first.to!]?.[1] : undefined;
  const subtitle = type === "trip" ? [where ? `Trip to ${where}` : "Trip", span(Math.min(...trip.map((one) => one.all_day ? one.start : one.start)), ends, home)].join(" · ") : undefined;
  return { version: 1, type, title: headline(trip, home), ...(subtitle ? { subtitle } : {}), facts, steps,
    sources: [...new Set(trip.map((one) => one.source))], ends_at: ends };
}

/** An appointment: on the calendar, a reminder the day before, and the cancel-by time when the email states one. */
export function appointmentCard(segment: Segment, now: number, home: string): TypedCard | undefined {
  if (segment.start <= now) return;
  const zone = segment.zone ?? home;
  const when = `${day(segment.start, zone)} ${clock(segment.start, zone)}`;
  const facts: CardFact[] = [{ label: "When", value: when, quote: segment.quote }];
  if (segment.place) facts.push({ label: "Where", value: segment.place });
  if (segment.cancel_by && segment.cancel_by > now) facts.push({ label: "Cancel by", value: `${day(segment.cancel_by, zone)} ${clock(segment.cancel_by, zone)}` });
  if (segment.confirmation) facts.push({ label: "Confirmation", value: segment.confirmation });
  const steps: CardStep[] = [{ id: stepId("cal", "appointment", segment.start), kind: "event", label: "Add to your calendar", detail: when, checked: true,
    events: [{ title: shown(segment.title, "Appointment"), start: segment.start, end: segment.end, place: shownPlace(segment.place), notes: "Added by Remy from your email." }] }];
  const before = segment.start - DAY;
  if (before > now) steps.push({ id: stepId("remind", segment.start), kind: "task", label: "Reminder the day before", detail: `${day(before, zone)} ${clock(before, zone)}`,
    checked: true, task: { title: `${shown(segment.title, "Appointment")} tomorrow at ${clock(segment.start, zone)}`, due: before } });
  return { version: 1, type: "appointment", title: `${segment.title}, ${weekday(segment.start, zone)} ${clock(segment.start, zone)}`, facts, steps,
    sources: [segment.source], ends_at: segment.end };
}

/** A bill or renewal as one to-do with its due date, the amount when printed beside it, and a link back to the email. */
export function dueCard(input: { source: string; notice: DueNotice; url?: string; now: number; home: string }): TypedCard | undefined {
  const { notice, home } = input;
  if (!(notice.due > input.now)) return;
  const due = day(notice.due, home);
  const facts: CardFact[] = [{ label: notice.type === "renewal" ? "Renews" : "Due", value: due, quote: notice.quote, ...(input.url ? { url: input.url } : {}) }];
  if (notice.amount) facts.push({ label: "Amount", value: notice.amount, quote: notice.quote });
  if (notice.autopay !== undefined) facts.push({ label: "Autopay", value: notice.autopay ? "On" : "Off" });
  const remind = Math.max(input.now + 3_600_000, notice.due - 2 * DAY);
  const base = shown(notice.title, notice.type === "renewal" ? "A subscription renews" : "Pay a bill");
  return {
    version: 1, type: notice.type, title: `${notice.title}, ${notice.type === "renewal" ? "" : "due "}${due}`, facts,
    steps: [{ id: stepId("todo", input.source, notice.due), kind: "task", label: "Add to to-dos", detail: `Reminder ${day(remind, home)}, 2 days before`, checked: true,
      task: { title: base, due: remind, notes: `Due ${due}`, exact: {
        title: base + (notice.amount ? `, ${notice.amount}` : ""), ...(input.url ? { notes: [`Due ${due}`, input.url].join("\n") } : {}) } } }],
    sources: [input.source], ends_at: notice.due,
  };
}
