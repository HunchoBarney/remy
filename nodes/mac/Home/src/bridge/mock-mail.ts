import type { Suggestion } from "./types"
import { mockCardOffers } from "./mock-cards"

const entry = "https://ircc.canada.ca/english/helpcentre/answer.asp?qnum=1116"
const entryByPassport = "https://www.canada.ca/en/immigration-refugees-citizenship/services/visit-canada/entry-requirements-country.html"
const forecast = "https://weather.gc.ca/en/location/index.html?coords=49.245,-123.115"
const cutoff = "https://www.aircanada.com/ca/en/aco/home/plan/check-in-information/check-in-and-boarding-times.html"
const route = "https://www.google.com/maps/dir/?api=1&origin=San+Francisco+Ferry+Building&destination=San+Francisco+International+Airport&travelmode=driving"
const checkIn = "https://www.aircanada.com/ca/en/aco/home/plan/check-in-information/how-to-check-in.html"

const fixtures = {
  travel: {
    name: "Travel",
    from: "Air Canada",
    title: "Your Vancouver flight is confirmed",
    detail: "Fly to Vancouver Dec 11; return Dec 14.",
    source: "Booking A2D7Q: Dec 11, SFO 9:10 am → YVR 11:30 am. Dec 14, YVR 5:40 pm → SFO 8:05 pm. Online check-in opens 24 hours before departure.",
    mail_actions: [{ kind: "calendar", label: "Add to calendar" }, { kind: "check_in_reminder", label: "Remind me to check in" }],
    mail_facts: [
      { text: "Canada entry: for this sample U.S. citizen, a valid U.S. passport; no visa or eTA.", sources: [{ url: entry }] },
      { text: "Pack a rain shell and warm layer. Sample Vancouver forecast, Dec 11–14: rain, 5–10°C.", sources: [{ url: forecast }] },
      { text: "Leave by 5:35 am PT from the Ferry Building if the drive takes 35 min (sample), with 2 hr before the 8:10 am check-in and bag-drop cutoff.", sources: [{ url: cutoff }, { url: route }] },
      { text: "Outbound online check-in opens Dec 10 at 9:10 am PT, 24 hours before departure.", sources: [{ url: checkIn }] },
    ],
  },
  invite: {
    name: "Invite",
    from: "Morgan Ellis",
    title: "Winter studio open house",
    detail: "Dec 12 at 5 pm; RSVP by Dec 8.",
    source: "We’re hosting an open house at Birch Studio on Dec 12, 5–7 pm. Please RSVP by Dec 8 so we can get a headcount.",
    mail_actions: [{ kind: "rsvp", label: "RSVP" }, { kind: "calendar", label: "Add to calendar" }],
    why: "You’ve saved Birch Studio events before.",
  },
  bill: {
    name: "Bill",
    from: "Xfinity",
    title: "Your December internet bill",
    detail: "$48.00 is due Dec 17.",
    source: "Your December statement is ready. Amount due: $48.00 by Dec 17. Auto-pay is off for this account.",
    mail_actions: [{ kind: "reminder", label: "Set reminder" }],
    mail_facts: [{ text: "Pay the bill on Xfinity’s website.", sources: [{ url: "https://www.xfinity.com/bill-pay" }] }],
  },
  delivery: {
    name: "Delivery",
    from: "Cedar Supply",
    title: "Your desk lamp has shipped",
    detail: "The lamp is expected Dec 4.",
    source: "Order CS-814 is on its way with UPS. Expected arrival: Dec 4 by 8 pm. Parcel reference: EXAMPLE-814.",
    mail_actions: [{ kind: "tracking", label: "Find tracking" }],
    mail_facts: [{ text: "Track the parcel on UPS.", sources: [{ url: "https://www.ups.com/track/" }] }],
  },
  meeting: {
    name: "Meeting",
    from: "Avery Ross",
    title: "Can we review the sample covers?",
    detail: "Avery needs 30 minutes next week.",
    source: "Could we find 30 minutes next week to go over the sample covers? Monday afternoon or Thursday morning would be ideal on my end.",
    mail_actions: [{ kind: "availability", label: "Find times" }, { kind: "draft_reply", label: "Draft reply" }],
  },
} satisfies Record<string, Pick<Suggestion, "title" | "detail" | "mail_actions" | "mail_facts" | "why"> & { name: string; from: string; source: string }>

const fallback = {
  ...fixtures.travel,
  name: "Travel · lookup fallback",
  mail_actions: [...fixtures.travel.mail_actions, { kind: "travel_profile", label: "Set passport country" }] satisfies Suggestion["mail_actions"],
  mail_facts: [
    { text: "Entry requirements are unknown without your passport country.", sources: [{ url: entryByPassport }] },
    { text: "The forecast lookup failed. No packing advice for these dates.", sources: [{ url: forecast }] },
    { text: "No leave-by time: drive estimate unavailable.", sources: [] },
    fixtures.travel.mail_facts[3],
  ],
}

export const mailScenes = [["cards", "Typed cards"], ["inbox", "Full Inbox"], ["all", "All mail"], ...Object.entries(fixtures).map(([id, { name }]) => [id, name]), ["info", "Informational"], ["travel-fallback", fallback.name]]

export const mockMailUpdates = (scene: string) => scene === "info" || scene === "all" ? ["The west entrance closes Thursday for painting; use the east entrance."] : []

export function mockMailOffers(scene: string, at: number): Suggestion[] {
  if (scene === "cards") return mockCardOffers(at)
  if (scene === "inbox") return [
    { id: "mail-preview-open-ticket", kind: "offer", at, title: "Symphony tickets", detail: "River Hall · What date are you going?",
      ticket_needs_date: true, mail_actions: [], rule: { id: "gmail.event", label: "Tickets and events" },
      source: [{ from: { name: "Box Office" }, app: "gmail", at, text: "Ticket order confirmed. Venue: River Hall. Choose your visit date." }] },
    ...mockMailOffers("invite", at), ...mockMailOffers("delivery", at), ...mockCardOffers(at), ...mockMailOffers("meeting", at),
  ]
  const entries = scene === "travel-fallback"
    ? [["travel-fallback", fallback] as const]
    : Object.entries(fixtures).filter(([id]) => scene === "all" || id === scene)
  return entries
    .map(([id, { name: _name, from, source, ...s }]) => ({
      ...s,
      id: `mail-preview-${id}`,
      kind: "offer",
      at,
      source: [{ from: { name: from }, at, text: source, app: "gmail" }],
    }))
}
