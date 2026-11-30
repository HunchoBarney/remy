import type { ResearchItem, TravelProfile } from "../src/mail-research.ts";

export const MAIL_NOW = Date.parse("2026-12-01T17:00:00Z");
export const MAIL_DAY = "2026-12-01";
export const MAIL_PROFILE = { passport: "Canada", fromCity: "Downtown Vancouver" } satisfies TravelProfile;

export const MAIL_SOURCES = {
  entry: "https://www.gov.uk/guidance/apply-for-an-electronic-travel-authorisation-eta",
  forecast: "https://weather.metoffice.gov.uk/forecast/gcpvj0v07",
  cutoff: "https://www.aircanada.com/ca/en/aco/home/plan/check-in-information/check-in-and-boarding-times.html",
  drive: "https://www.yvr.ca/en/passengers/transportation",
  checkin: "https://www.aircanada.com/ca/en/aco/home/plan/check-in-information/check-in-and-boarding-times.html",
  payment: "https://www.bchydro.com/accounts-billing/bill-payment.html",
  tracking: "https://www.ups.com/track",
} as const;

const departureQuote = "Dec 4, 2026: 6:30 pm PST";
const details = { arrivalAirport: null, destinationCountry: null, purpose: null, airport: null, departure: null, departureQuote: null,
  firstDay: null, lastDay: null, crossBorder: null };
export const MAIL_RESEARCH = {
  travel: { company: "Air Canada", arrivalAirport: "LHR", destinationCountry: "GB", purpose: "tourism", airport: "YVR",
    departure: "2026-12-04T18:30:00-08:00", departureQuote, firstDay: "2026-12-05", lastDay: "2026-12-08", crossBorder: true },
  bill: { ...details, company: "BC Hydro" },
  delivery: { ...details, company: "UPS" },
} satisfies Record<ResearchItem["intent"], ResearchItem["details"]>;

const lines = {
  travel: [
    ["entry", "-", "Travelers with a passport issued by Canada need a UK electronic travel authorisation (ETA) for a short tourist visit."],
    ["forecast", "-", "London showers are forecast for 2026-12-05 to 2026-12-08; pack a rain shell and waterproof shoes."],
    ["cutoff", "180", "Air Canada recommends you arrive 180 minutes before departure for international flights."],
    ["drive", "30", "Allow about 30 minutes to drive from downtown Vancouver to YVR."],
    ["checkin", "24", "Air Canada online check-in opens 24 hours before departure for YVR to LHR."],
  ],
  bill: [["payment", "-", "Pay your bill on the BC Hydro bill payment page."]],
  delivery: [["tracking", "-", "Track your delivery on the UPS tracking page."]],
} as const;

export function annotatedResearch(targets: { n: number; intent: ResearchItem["intent"] }[], missing = false) {
  let text = "";
  const annotations = [];
  for (const { n, intent } of targets) for (const [kind, amount, value] of lines[intent]) {
    text += `@${n}|${kind}|${amount}|`;
    const start = text.length;
    text += value;
    if (!missing) annotations.push({ type: "url_citation", start_index: start, end_index: text.length, url: MAIL_SOURCES[kind], title: new URL(MAIL_SOURCES[kind]).hostname });
    text += "\n";
  }
  return { status: "completed", output: [{ type: "message", content: [{ type: "output_text", text, annotations }] }] };
}

export const MAIL_CASES = [
  {
    id: "flight", intent: "travel", sender: "Air Canada <no-reply@air-canada.example>",
    subject: "Your flight to London is confirmed", category: "CATEGORY_UPDATES",
    text: `Air Canada confirmed your outbound flight on ${departureQuote} from Vancouver International (YVR), arriving in London Heathrow (LHR) at noon GMT on Dec 5. Return Dec 8 from Heathrow at 1 pm GMT, arriving in Vancouver at 2:45 pm PST. London hotel booked Dec 5–8 for your sightseeing trip.`,
    actions: ["calendar", "travel_checklist"], reply: false,
    model: { actions: ["calendar"], summary: "Vancouver to London Dec 4, returning Dec 8; hotel booked for three nights.", length: "short",
      research: { ...MAIL_RESEARCH.travel, departure: null } },
  },
  {
    id: "invite", intent: "invite", sender: "Jamie <jamie@example.net>",
    subject: "Winter studio open house", category: "",
    text: "You’re invited Friday, Dec 11, 2026, 6–8 pm Pacific at Bristle Studio. Please RSVP using the event form by Wednesday: https://example.net/studio-rsvp.",
    actions: ["rsvp", "calendar"], reply: false,
    model: { actions: ["calendar", "rsvp"], summary: "Studio open house Dec 11 at 6 pm Pacific. RSVP on the event form." },
  },
  {
    id: "bill", intent: "bill", sender: "BC Hydro <billing@bc-hydro.example>",
    subject: "December electric statement", category: "CATEGORY_UPDATES",
    text: "Your December BC Hydro electric bill is $48.12. Payment is due Dec 18, 2026. Autopay is not enabled.",
    actions: ["reminder"], reply: false,
    model: { actions: ["reminder"], summary: "Your $48.12 BC Hydro bill is due Dec 18.", research: MAIL_RESEARCH.bill },
  },
  {
    id: "delivery", intent: "delivery", sender: "Harbor Supply <updates@harbor.example>",
    subject: "Your order is on its way", category: "CATEGORY_UPDATES",
    text: "Your notebook order shipped with UPS. Tracking number: 1ZTEST000000000001. Estimated delivery: Thursday, Dec 3, 2026.",
    actions: ["tracking"], reply: false,
    model: { actions: ["tracking"], summary: "UPS expects your notebook order to arrive Dec 3.", research: MAIL_RESEARCH.delivery },
  },
  {
    id: "meeting", intent: "meeting", sender: "Morgan <morgan@example.net>",
    subject: "Time for a 30-minute review next week?", category: "",
    text: "Could you email me a couple of times you’re free next Tuesday or Wednesday for a 30-minute review? Pacific time works for me.",
    actions: ["availability", "draft_reply"], reply: true,
    model: { actions: ["availability"], summary: "Morgan wants 30 minutes next Tuesday or Wednesday and asked you to send times." },
  },
  {
    id: "informational", intent: "informational", sender: "Avery <avery@example.net>",
    subject: "FYI: West entrance is closed Thursday", category: "",
    text: "The west entrance will be closed Thursday for painting. The east entrance is open as usual. This is just a heads-up.",
    actions: ["summary"], reply: false,
    model: { actions: [], summary: "The west entrance closes Thursday for painting; use the east entrance." },
  },
] as const;
