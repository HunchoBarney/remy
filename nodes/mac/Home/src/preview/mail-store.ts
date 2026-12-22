import { useSyncExternalStore } from "react"
import { clock } from "@/lib/clock"

/** The preview's stand-in for Mail. REMY-33's mail view, on brain/src/mail-contract.ts, replaces this folder. */
export type Sort = "people" | "money" | "travel" | "receipts" | "newsletters" | "updates"
export interface Message { from: string; email: string; you?: true; at: number; text: string; files?: { name: string; size: string }[] }
export interface Mail {
  id: string; account: "me" | "work"; to?: string; subject: string; messages: Message[]; unread?: boolean; starred?: boolean; box: "inbox" | "archive" | "sent" | "drafts"
  sort: Sort; reply?: "yes" | "waiting"; chip?: string; late?: boolean; gist?: string; asks?: string[]; draft?: string; by?: string; labels?: string[]
}
const H = 3_600_000, D = 24 * H
const seed = (now: number): Mail[] => {
  const m = (ago: number, from: string, email: string, text: string, files?: Message["files"]): Message => ({ from, email, at: now - ago, text, files })
  const you = (ago: number, text: string): Message => ({ from: "You", email: "karan@example.com", you: true, at: now - ago, text })
  return [
    { id: "kitchen", account: "me", box: "inbox", sort: "people", unread: true, reply: "yes", chip: "$4,180 · by Wed", subject: "Kitchen quote, final numbers?", labels: ["House"], gist: "Mike came down to $4,180 and wants a yes by Wednesday to hold January 5. The backsplash isn’t in the quote.", asks: ["Say yes by Wednesday", "Pick a start date"],
      draft: "Thanks Mike. $4,180 works if it includes the backsplash. Can you start the week of January 5?", by: "juno",
      messages: [you(6 * D, "Hi Mike, thanks for coming by. Could you send final numbers for the counters and sink? We’d like to start early January."), m(2 * D, "Mike Alvarez", "mike@alvarezkitchens.example", "Hey Karan, working on it. Waiting on the stone yard for one price."), m(35 * 60_000, "Mike Alvarez", "mike@alvarezkitchens.example", "Karan,\n\nFinal numbers attached. $4,180 all in for the counters, undermount sink and plumbing hookup. That’s down from $4,600, the yard had a remnant that fits.\n\nI can hold the week of January 5 for you, but I need a yes by Wednesday or it goes to another job.\n\nMike", [{ name: "Alvarez-quote-final.pdf", size: "212 KB" }])] },
    { id: "lease", account: "me", box: "inbox", sort: "money", unread: true, starred: true, reply: "yes", chip: "$3,150 · sign by Mon", late: true, subject: "Lease renewal for 2026", labels: ["House"], gist: "Rent goes from $3,050 to $3,150 on February 1. She needs a signature by Monday. Everything else matches last year’s lease.", asks: ["Sign by Monday"], messages: [m(3 * H, "Dana Whitfield", "dana@whitfieldproperties.example", "Hi Karan,\n\nAttached is the renewal for 2026. The only change is rent, $3,150 from February 1.\n\nPlease sign by Monday so I can file it before the holiday.\n\nThank you,\nDana", [{ name: "Lease-2026.pdf", size: "1.1 MB" }])] },
    { id: "alex", account: "work", box: "inbox", sort: "people", unread: true, reply: "yes", chip: "Waiting 3 h", subject: "Re: Friday design sync", gist: "Alex wants to know if 3 PM Friday works. You’re free then.", draft: "Friday works. 3 PM at the office?", by: "juno", messages: [you(D, "Want to look at the new Home together this week?"), m(3 * H, "Alex Chen", "alex@northwind.example", "Yes! Does 3 pm Friday work for you? I can book the big room.\n\nAlso bringing Priya, she has thoughts on onboarding.")] },
    { id: "dmv", account: "me", box: "inbox", sort: "money", chip: "Due Dec 28", subject: "Your vehicle registration renewal is due", gist: "Registration runs out December 28. You can renew online with the last 5 of the VIN.", labels: ["Car"], messages: [m(5 * H, "California DMV", "noreply@dmv.example", "Your vehicle registration expires on December 28, 2026.\n\nRenew online, by mail or at a kiosk. You will need your license plate number and the last five characters of your VIN.")] },
    { id: "stripe", account: "work", box: "inbox", sort: "updates", unread: true, chip: "3 new", subject: "3 people joined the Remy beta", gist: "Three sign-ups since yesterday. 41 in total.", messages: [m(4 * H, "Remy beta", "beta@remy.example", "3 people joined since yesterday. That makes 41.")] },
    { id: "sam", account: "work", box: "inbox", sort: "people", reply: "yes", chip: "By Wed", subject: "Pricing page copy", gist: "Sam asks if the pricing copy landed. Legal wants a look by Wednesday.", asks: ["Send Legal the copy by Wednesday"], messages: [m(6 * H, "Sam Lee", "sam@remy.example", "Did the pricing page copy land? Legal wants a look by Wednesday.\n\nIf it’s easier, send me the doc and I’ll walk them through it.")] },
    { id: "united", account: "me", box: "inbox", sort: "travel", chip: "Dec 30 · 9:40 AM", subject: "Your trip to Vancouver is confirmed", gist: "UA 2201, December 30, 9:40 AM from SFO. Seat 14C. Check-in opens December 29.", labels: ["Travel"], messages: [m(D, "United Airlines", "receipts@united.example", "Confirmation MK4T9Q\n\nSan Francisco (SFO) to Vancouver (YVR)\nWednesday, December 30, 9:40 AM – 11:58 AM\nUA 2201 · Seat 14C\n\nTotal $218.40")] },
    { id: "github", account: "work", box: "inbox", sort: "updates", subject: "[remy] Review requested on #512", gist: "Patch opened this. The Swift check is still running.", messages: [m(1.5 * H, "GitHub", "notifications@github.example", "HunchoBarney/remy#512\nReconnect at once when the network returns\n\n+17 −2 in 2 files")] },
    { id: "keyboard", account: "me", box: "inbox", sort: "people", reply: "waiting", chip: "No reply 4 d", subject: "Replacement keyboard", gist: "You asked for a delivery date on Thursday. Northwind Repairs hasn’t answered.", messages: [m(6 * D, "Northwind Repairs", "help@northwindrepairs.example", "We’ve ordered the part. We’ll let you know when it ships."), you(4 * D, "Thanks. Do you have a date? I need the laptop before the 30th.")] },
    { id: "mum", account: "me", box: "inbox", sort: "people", starred: true, subject: "Photos from the weekend?", gist: "Your mum would like the photos from Saturday.", messages: [m(D + 3 * H, "Mum", "mum@family.example", "Beta, can you send the photos from Saturday? Papa wants to print the one by the lake.\n\nAlso what time do you land on the 30th?")] },
    { id: "apple", account: "me", box: "inbox", sort: "receipts", subject: "Your receipt from Apple", messages: [m(D + 5 * H, "Apple", "no_reply@apple.example", "iCloud+ 200 GB\nMonthly · $2.99")] },
    { id: "blue", account: "me", box: "inbox", sort: "receipts", subject: "Receipt: Blue Bottle, $11.40", messages: [m(D + 8 * H, "Square", "receipts@square.example", "Blue Bottle Coffee\nCortado, croissant\nTotal $11.40")] },
    { id: "stratechery", account: "me", box: "inbox", sort: "newsletters", unread: true, subject: "The assistant that calls you back", messages: [m(7 * H, "Weekly Dispatch", "hello@dispatch.example", "This week: why assistants that act need to show their work, and what that means for the apps around them.")] },
    { id: "figma", account: "work", box: "inbox", sort: "updates", subject: "Priya commented on Onboarding v4", messages: [m(9 * H, "Figma", "comments@figma.example", "Priya Raman: “The permissions step still reads like a warning. Can we lead with what he gets?”")] },
    { id: "lumber", account: "me", box: "inbox", sort: "newsletters", subject: "Last day: 20% off tile", messages: [m(10 * H, "Bay Tile", "deals@baytile.example", "20% off all subway tile. Ends tonight.")] },
    { id: "sent1", account: "work", box: "sent", sort: "people", subject: "Onboarding notes", messages: [you(D + 2 * H, "Notes from today are in the doc. The permissions screen is the one to fix first.")] },
  ]
}

let mails: Mail[] = []
/** Dated from the preview's clock, so it runs once that is set. */
export const startMail = (empty: boolean) => { mails = empty ? [] : seed(clock()); tell() }
let place = { box: "inbox", id: undefined as string | undefined, account: "" }
let state = { mails, place }
const listeners = new Set<() => void>()
const tell = () => { state = { mails, place }; listeners.forEach((l) => l()) }
export const useMail = () => useSyncExternalStore((l) => { listeners.add(l); return () => { listeners.delete(l) } }, () => state, () => state)
export const change = (id: string, patch: Partial<Mail>) => { mails = mails.map((m) => (m.id === id ? { ...m, ...patch } : m)); tell() }
export const show = (patch: Partial<typeof place>) => { place = { ...place, ...patch }; tell() }
let sent: ((id: string) => void) | undefined
export const onSent = (fn: (id: string) => void) => { sent = fn }
export const reply = (id: string, text: string) => { change(id, { draft: undefined, reply: undefined, chip: undefined, messages: [...mails.find((m) => m.id === id)!.messages, { from: "You", email: "karan@example.com", you: true, at: clock(), text }] }); sent?.(id) }
export const write = (to: string, subject: string, text: string) => { mails = [{ id: "sent-" + mails.length, account: "me", box: "sent", sort: "people", to, subject, messages: [{ from: "You", email: "karan@example.com", you: true, at: clock(), text }] }, ...mails]; tell() }
export const mailOf = (id: string) => mails.find((m) => m.id === id)

export const boxes: Record<string, (m: Mail) => boolean> = {
  inbox: (m) => m.box === "inbox", reply: (m) => m.box === "inbox" && m.reply === "yes", waiting: (m) => m.reply === "waiting", starred: (m) => Boolean(m.starred),
  drafts: (m) => m.draft !== undefined, sent: (m) => m.box === "sent" || m.messages.some((x) => x.you), all: () => true, archive: (m) => m.box === "archive",
}
export const sorts: { sort: Sort; label: string }[] = [{ sort: "people", label: "People" }, { sort: "money", label: "Bills and money" }, { sort: "travel", label: "Travel" }, { sort: "receipts", label: "Receipts" }, { sort: "newsletters", label: "Newsletters" }, { sort: "updates", label: "Updates" }]
export const inBox = (box: string, account: string) => (m: Mail) => (!account || m.account === account) && (box.startsWith("sort:") ? m.box === "inbox" && m.sort === box.slice(5) : box.startsWith("label:") ? Boolean(m.labels?.includes(box.slice(6))) : (boxes[box] ?? boxes.inbox)(m))
export const newest = (m: Mail) => m.messages[m.messages.length - 1].at

/** What Remy can do to the mail on screen, in the preview. */
export function actOnMail(id: string, text: string): { say: string; did?: { text: string; app: string }; todo?: string } | undefined {
  const mail = mailOf(id)
  if (!mail) return undefined
  const who = [...mail.messages].reverse().find((m) => !m.you)?.from ?? "them"
  if (/to-?do|remind/i.test(text)) return { say: "It’s on your list, linked to this email.", did: { text: "Made a to-do from " + who + "’s email", app: "gmail" }, todo: mail.asks?.[0] ?? mail.subject }
  if (/calendar|date/i.test(text)) return { say: "Added to your calendar with a link back to this email.", did: { text: "Added " + (mail.chip ?? mail.subject) + " to Calendar", app: "googlecalendar" } }
  if (/archive/i.test(text)) { change(id, { box: "archive" }); return { say: "Archived. It’s still in All mail.", did: { text: "Archived “" + mail.subject + "”", app: "gmail" } } }
  const first = who.split(" ")[0]
  if (mail.sort !== "people" && mail.id !== "lease") return { say: "This one comes from a machine, so there’s nobody to reply to. " + (mail.gist ?? "") }
  const words = /\b(no|decline|pass|can.t)\b/i.test(text) ? "Hi " + first + ", thanks for this. It doesn’t work for me this time, but I’d like to keep talking in the new year." : /short/i.test(text) ? "Yes, that works. Thanks " + first + "." : /backsplash|tile/i.test(text) ? "Hi " + first + ",\n\nYes to $4,180, and January 5 works. Does that include the backsplash? If not, what would it add?\n\nKaran" : "Hi " + first + ",\n\nThanks for sending this over. That works for me. I’ll get it back to you by Monday.\n\nKaran"
  change(id, { draft: words, by: "remy" })
  return { say: "I’ve put it in the reply box. Change what you like, then press Send." }
}
