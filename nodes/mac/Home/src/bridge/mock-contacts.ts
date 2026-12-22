import { clock } from "@/lib/clock"
import { MAIL_CAPABILITY, type MailAnswer, type MailRow } from "@/lib/mail"
import type { Bridge, CalEvent, ChatMessage, ContactWork, Inbound, MacContact } from "./types"

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR

const book: MacContact[] = [
  { id: "priya", name: "Priya Raman", organization: "Northwind", title: "Design director", emails: ["priya@example.com"], phones: ["+1 (415) 555-0106"], labels: { "priya@example.com": "work", "+1 (415) 555-0106": "mobile" } },
  { id: "alex", name: "Alex Chen", organization: "Northwind", title: "Head of design", emails: ["alex@example.com"], phones: ["(415) 555-0117"], labels: { "alex@example.com": "work", "(415) 555-0117": "mobile" } },
  { id: "jordan", name: "Jordan Park", organization: "", emails: [], phones: ["+1 (604) 555-0112"], labels: { "+1 (604) 555-0112": "mobile" } },
  { id: "dana", name: "Dana Whitfield", organization: "Parkside", title: "Property manager", emails: ["dana@example.com", "leasing@example.com", "dana.whitfield@example.org"], phones: ["+1 (415) 555-0121", "+1 (415) 555-0122"], labels: { "dana@example.com": "work", "leasing@example.com": "office", "dana.whitfield@example.org": "home", "+1 (415) 555-0121": "mobile", "+1 (415) 555-0122": "work" } },
  { id: "sam", name: "Sam Lee", organization: "Northwind", title: "Chief of staff", emails: ["sam@example.com"], phones: ["+1 (415) 555-0130"], labels: { "sam@example.com": "work" } },
  { id: "sam-2", name: "Sam Lee", organization: "Tidewater Climbing", emails: ["sam.lee@example.org"], phones: ["+1 (604) 555-0131"], labels: { "+1 (604) 555-0131": "mobile" } },
  { id: "lena", name: "Lena Park", organization: "", emails: ["lena@example.com", "parks@example.com"], phones: ["+1 (604) 555-0140"], labels: { "parks@example.com": "home" } },
  { id: "theo", name: "Theo Park", organization: "", emails: ["parks@example.com"], phones: ["+1 (604) 555-0141"], labels: { "parks@example.com": "home" } },
  { id: "birch", name: "Birch Studio", organization: "Birch Studio", emails: ["hello@birch.example.com"], phones: ["+1 (415) 555-0150"], labels: { "+1 (415) 555-0150": "main" } },
  { id: "morgan", name: "Morgan Ellis", organization: "Birch Studio", title: "Studio manager", emails: ["morgan@birch.example.com"], phones: [] },
  { id: "ines", name: "Inés Duarte", organization: "Birch Studio", title: "Ceramicist", emails: ["ines@birch.example.com"], phones: [] },
]

function recent(now: number): ContactWork[] {
  return [
    { id: "slack:C08:1732", app: "slack", name: "Priya Raman", handle: "@priya", title: "Can you look at the onboarding copy before 4?", at: now - 4 * HOUR },
    { id: "review", app: "gmail", name: "Priya Raman", handle: "priya@example.com", title: "Can you review the new onboarding copy?", at: now - HOUR },
    { id: "gmail:18f2a", app: "gmail", name: "Alex Chen", handle: "alex@example.com", title: "Re: Friday design sync", at: now - 3 * HOUR },
    { id: "design", app: "googlecalendar", name: "Priya Raman", handle: "priya@example.com", title: "Design review · Room 4B", at: now - 5 * HOUR },
    { id: "kitchen", app: "gmail", name: "Mike Alvarez", handle: "mike@example.com", title: "Kitchen quote", at: now - 8 * HOUR },
    { id: "github:remy#41", app: "github", name: "maya-dev", handle: "maya-dev", title: "Per-user homes and billing #41", at: now - 10 * HOUR },
    { id: "slack:D02:1801", app: "slack", name: "Sam Lee", handle: "@sam", title: "Handoff notes for next week", at: now - 24 * HOUR },
    { id: "gmail:18f19", app: "gmail", name: "Dana Whitfield", handle: "dana@example.com", title: "Lease renewal for 2026", at: now - 26 * HOUR },
    { id: "copy", app: "gmail", name: "Priya Raman", handle: "priya@example.com", title: "Onboarding v3.pdf", at: now - 25 * HOUR },
  ]
}

const BOX = "a".repeat(64)
const me = { name: "You", email: "you@example.com", you: true as const }
const person = (name: string, email: string) => ({ name, email })
const priya = person("Priya Raman", "priya@example.com")
const alex = person("Alex Chen", "alex@example.com")
const sam = person("Sam Lee", "sam@example.com")
const dana = person("Dana Whitfield", "dana@example.com")

function mailbox(now: number): MailRow[] {
  const row = (id: string, people: MailRow["people"], subject: string, snippet: string, ago: number, more: Partial<MailRow> = {}): MailRow =>
    ({ id, account: BOX, subject, people, snippet, at: now - ago, unread: false, starred: false, labels: ["INBOX"], messages: [id], ...more })
  return [
    row("18f40", [priya, me], "Can you review the new onboarding copy?", "I moved the permissions step to the second screen. Is the wording still right for the Mac?", HOUR, { unread: true, sort: { kind: "person", reply: "yes" } }),
    row("18f39", [priya, me], "Onboarding v3.pdf", "Final pages attached, with the new illustrations.", 25 * HOUR, { files: true }),
    row("18f12", [me, { ...priya, to: true }], "Launch checklist", "Here’s what’s left on my side before Thursday.", 3 * DAY, { labels: ["SENT"] }),
    row("18e88", [priya, alex, me], "Icon set, round two", "The rounder ones read better at 16 px. Alex, can you try the outline weight?", 6 * DAY),
    row("18e20", [priya, me], "Lisbon in spring?", "Tomás and I are looking at the first week of April.", 12 * DAY),
    row("18d77", [priya, me], "Invoice for the type licence", "Paid it on my card. The receipt is attached for expenses.", 34 * DAY, { files: true }),
    row("18c02", [me, { ...priya, to: true }], "Thank you", "That was the calmest launch day I can remember.", 160 * DAY, { labels: ["SENT"] }),
    row("18f2a", [alex, me], "Re: Friday design sync", "Does 3 pm work for you? I can book the big room.", 3 * HOUR, { sort: { kind: "person", reply: "yes" } }),
    row("18f19", [dana, me], "Lease renewal for 2026", "Attached is the renewal. Please sign by Monday so I can file it.", 26 * HOUR, { files: true }),
    row("18a11", [person("Dana Whitfield", "leasing@example.com"), me], "Water shut off Tuesday 9 to 11", "The building is replacing a valve on your floor.", 15 * DAY),
    row("18f77", [person("Mike Alvarez", "mike@example.com"), me], "Kitchen quote", "Cabinets and counters come to $14,200. I can start the week of the 12th.", 8 * HOUR, { files: true }),
    row("18f60", [person("The Parks", "parks@example.com"), me], "Sunday lunch", "Come around noon. We’ll do the dumplings again.", 2 * DAY),
    row("18f31", [me, { ...person("Noor Haddad", "noor@example.org"), to: true }], "Intro from Priya", "Good to meet you. Does Tuesday afternoon work for a call?", 4 * DAY, { labels: ["SENT"] }),
  ]
}

const chats: Record<string, [ago: number, text: string, you?: true][]> = {
  priya: [[20 * MIN, "Running two minutes late"], [22 * MIN, "On my way up, I have the printouts", true], [2 * DAY, "The new icons look great"], [2 * DAY + 5 * MIN, "Which set did you go with?", true], [2 * DAY + HOUR, "Round two, the softer corners"], [9 * DAY, "Happy birthday!"]],
  jordan: [[3 * HOUR, "Souvla on Hayes at 12:30?"], [3 * HOUR + 4 * MIN, "Lunch tomorrow?", true], [6 * DAY, "That trail was no joke"]],
  lena: [[DAY, "Got the tickets!"]],
}

/** Weeks either side of today, for a person's next and past meetings. */
function meetings(now: number, calendar: string): CalEvent[] {
  const at = (days: number, hour: number) => new Date(now).setHours(hour, 0, 0, 0) + days * DAY
  const event = (id: string, title: string, days: number, hour: number, people: { name: string; email: string }[], place?: string): CalEvent =>
    ({ id: `contacts-${id}`, calendar, title, start: at(days, hour), end: at(days, hour) + HOUR, place, attendees: [...people.map(p => ({ ...p, status: "yes" as const })), { name: me.name, you: true, status: "yes" }] })
  return [
    event("one-3", "1:1 with Priya", -3, 11, [priya]), event("one-10", "1:1 with Priya", -10, 11, [priya]), event("one-17", "1:1 with Priya", -17, 11, [priya]),
    event("retro", "Q4 retro", -6, 14, [sam, priya, alex], "Room 4B"), event("kick", "Launch kickoff", -21, 10, [sam, priya, alex], "Room 4B"), event("one+4", "1:1 with Priya", 4, 11, [priya]),
    event("walk", "Lease walkthrough", 6, 16, [dana], "Parkside, unit 5"), event("quote", "Kitchen measure-up", -12, 9, [person("Mike Alvarez", "mike@example.com")]),
  ]
}

const firsts = "Ada Bela Caio Dara Elif Finn Gita Hugo Iris Jonas Kaya Liam Mina Nico Orla Pavel Quinn Rhea Soren Tara Umar Vera Wren Xenia Yusuf Zora".split(" ")
const lasts = "Abbot Bianchi Castell Dorsey Eriksen Farrow Gallo Hartley Ivers Jansen Kessler Lindqvist Marlow Norrby Okafor Pereira Quill Rossi Santos Thorne Ueda Varga Whitlock Yates Zeller".split(" ")
const firms = "Alder & Co|Brightwater|Cobalt Labs|Driftwood|Elm Street Dental|Foxglove|Granite Works|Harbor Press|Inkwell|Juniper Health".split("|")
const crowd = (count: number): MacContact[] => Array.from({ length: count }, (_, i) => {
  const name = `${firsts[i % 26]} ${lasts[Math.floor(i / 26) % 25]}${i >= 650 ? " " + String.fromCharCode(65 + Math.floor(i / 650)) + "." : ""}`
  return { id: `many-${i}`, name, organization: i % 3 ? firms[i % 10] : "", emails: i % 4 ? [`person${i}@example.com`] : [], phones: i % 5 ? [`+1 (000) 555-${String(i).padStart(4, "0")}`] : [] }
})

const long: MacContact[] = [
  { id: "long", name: "María-José Fernández de la Cruz-Sutherland", organization: "International Conference on Assistive Technologies and Accessibility", title: "Associate director of partnerships and community programmes", emails: ["maria-jose.fernandez-de-la-cruz-sutherland+events@example.org"], phones: ["+1 (604) 555-0145 ext. 104"] },
  { id: "short", name: "李", organization: "", emails: [], phones: [] },
  { id: "phone", name: "", organization: "", emails: [], phones: ["+1 (604) 555-0142"] },
]

const photo = "data:image/svg+xml," + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96"><defs><linearGradient id="a" x2="0" y2="1"><stop stop-color="#f6c9a8"/><stop offset="1" stop-color="#c8677f"/></linearGradient></defs><rect width="96" height="96" fill="url(#a)"/><circle cx="48" cy="38" r="17" fill="#5a2f3a"/><path d="M14 96c2-24 16-34 34-34s32 10 34 34z" fill="#5a2f3a"/></svg>`)

export const contactScenes = ["busy", "allowed", "many", "denied", "unavailable", "no-mail", "no-apps", "slow", "broken"] as const
type Scene = "default" | "empty" | "long" | (typeof contactScenes)[number]

/** Contacts' own sample people over the preview's brain. The named scenes also answer for Gmail, Messages and photos. */
export function withContactFixtures(bridge: Bridge, scene: Scene = "default"): Bridge {
  const listeners = new Set<(message: Inbound) => void>()
  const full = !["default", "empty", "long"].includes(scene)
  const gmail = full && scene !== "no-mail" && scene !== "no-apps"
  const addresses = new Map([...book].reverse().map(card => [card.name, card.emails[0]]))
  const emit = (message: Inbound | MailAnswer, delay = 0) => {
    const go = () => listeners.forEach(listener => listener(message as Inbound))
    if (delay) setTimeout(go, delay)
    else go()
  }
  return {
    send(message) {
      const wait = scene === "slow" ? 4_000 : 160
      if (message.type === "contacts.mac") {
        const entries = scene === "empty" ? [] : scene === "long" ? long : scene === "many" ? [...book, ...crowd(5_000 - book.length)] : book
        return emit(scene === "denied" || scene === "unavailable" ? { type: "contacts.mac", id: message.id, status: scene } : { type: "contacts.mac", id: message.id, status: "ready", entries })
      }
      if (message.type === "contacts.photo") return emit({ type: "contacts.photo", id: message.id, ...(message.contact === "priya" && { photo }) }, 60)
      if (message.type === "contacts.open") return emit({ type: "ok", id: message.id })
      if (message.type === "contacts.messages") {
        const handle = book.find(card => card.id === message.contact)?.phones[0] ?? ""
        const texts = (full && scene !== "broken" && chats[message.contact ?? ""]) || []
        return emit({ type: "contacts.messages", id: message.id, messages: texts.map(([ago, text, you], i): ChatMessage => ({ id: `${message.contact}-${i}`, at: clock() - ago, text, handle, ...(you && { you }) })) }, 60)
      }
      if (gmail && message.type === "mail.accounts") return emit({ type: "mail.accounts", id: message.id, accounts: [{ key: BOX, address: me.email, name: me.name, labels: [] }] }, 80)
      if (gmail && message.type === "mail.list") {
        if (scene === "broken" && message.view.query) return emit({ type: "error", id: message.id, error: "Gmail didn’t answer" }, wait)
        const wanted = [...(message.view.query ?? "").matchAll(/(?:from|to|cc):([^\s}]+)/g)].map(match => match[1].toLowerCase())
        const rows = mailbox(clock()).filter(row => message.view.query === "in:sent" ? row.labels.includes("SENT") : !wanted.length || row.people.some(p => wanted.includes(p.email)))
        return emit({ type: "mail.page", id: message.id, page: { account: BOX, rows }, left: 0 }, wait)
      }
      if (gmail && message.type === "mail.outbox") return emit({ type: "mail.outbox", id: message.id, items: [] })
      if (full && scene === "broken" && message.type === "calendar.get" && message.id.startsWith("contacts-")) return emit({ type: "error", id: message.id, error: "" }, wait)
      return bridge.send(message)
    },
    subscribe(listener) {
      listeners.add(listener)
      const off = bridge.subscribe(message => {
        if (message.type === "feed" && message.items) return listener({ ...message, contacts: ["empty", "long", "no-apps"].includes(scene) ? [] : recent(clock()), ...(scene === "no-apps" && { items: [] }) })
        if (!full) return listener(message)
        if (message.type === "features" && gmail) return listener({ ...message, types: [...message.types, MAIL_CAPABILITY] })
        if (message.type === "apps" && message.apps && scene === "no-apps") return listener({ ...message, apps: [] })
        if (message.type === "apps" && message.apps && gmail) return listener({ ...message, apps: message.apps.map(app => app.slug === "gmail" ? { ...app, accounts: [{ key: BOX, account: me.email, status: "connected" as const }] } : app) })
        if (message.type === "settings" && ["allowed", "many", "slow", "broken"].includes(scene)) return listener({ ...message, settings: { ...message.settings, contacts: true } })
        if (message.type === "calendar") {
          const events = [...message.events ?? [], ...(message.id?.startsWith("contacts-") ? meetings(clock(), message.calendars.find(c => c.source === "googlecalendar")?.id ?? "") : [])]
            .map(event => ({ ...event, attendees: event.attendees?.map(p => ({ ...p, ...(addresses.has(p.name) && { email: addresses.get(p.name) }) })) }))
          return listener({ ...message, events })
        }
        listener(message)
      })
      return () => { listeners.delete(listener); off() }
    },
  }
}
