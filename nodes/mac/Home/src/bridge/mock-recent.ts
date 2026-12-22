import type { MailRow } from "./types"

const HOUR = 3_600_000
const rows: [hours: number, from: string, title: string, snippet: string, kind: string, flags?: string][] = [
  [0.4, "Jordan Park", "Dinner Saturday?", "Kaya has a table for four at 7:30. Want me to take it?", "person", "u"],
  [1.2, "United Airlines", "Your trip to Vancouver", "SFO to YVR, Jan 9 at 9:10 AM. Confirmation K7Q2PD.", "travel", "u"],
  [2.1, "Stratechery", "The end of the app store era", "Monday's note on where software gets sold next.", "newsletter", "u"],
  [3, "Maya Ortiz", "Notes from the design review", "Three things to settle before Thursday, the first is the sidebar.", "person"],
  [4.5, "Uniqlo", "Heattech, two for one", "Ends Sunday. In stores and online.", "promotion", "u"],
  [5, "GitHub", "Run failed: ci on main", "home / vitest failed in 2 minutes.", "notification"],
  [7, "City Power", "Your December bill is ready", "Amount due: $48.00 by Dec 28.", "bill", "u"],
  [20, "Priya Raman", "Re: Launch copy", "Perfect, that's the version. Thank you.", "person", "a"],
  [22, "UPS", "Your package arrives today", "Desk lamp, by 8 PM. Left at the front door if you're out.", "delivery"],
  [26, "Morning Brew", "Issue #1204: rates, again", "Markets rose for a third day.", "newsletter", "u"],
  [28, "LinkedIn", "You appeared in 9 searches", "See who's looking.", "notification", "u"],
  [31, "Bay Dental", "Appointment reminder", "Cleaning with Dr. Osei, Tuesday at 2:00 PM.", "appointment"],
  [47, "Ben from Scalewise", "Quick idea for Northwind", "Worth fifteen minutes next week?", "outreach", "u"],
  [50, "1Password", "Your family plan renews Jan 4", "$59.88 will be charged to the card ending 4471.", "renewal"],
  [55, "REI", "Members get 20% off one item", "Through December 24.", "promotion", "u"],
  [73, "Dana Whitfield", "Garage remote", "I left a spare with the front desk.", "person"],
  [80, "The Verge", "Weekly digest", "The ten stories people read this week.", "newsletter", "u"],
]

/** Synthetic recent mail for the preview. */
export const mockRecentMail = (now: number): MailRow[] => rows.map(([hours, name, title, snippet, mail_kind, flags = ""], i) => ({
  id: `gmail:recent-${i}`, app: "gmail", kind: "reply", reply_expected: mail_kind === "person" ? undefined : false, from: { name, id: name }, title, snippet, at: now - hours * HOUR, url: "https://mail.google.com",
  mail_kind, matters: !flags.includes("a") && !["newsletter", "promotion", "notification", "outreach"].includes(mail_kind), ...(flags.includes("u") ? { unread: true as const } : {}), ...(flags.includes("a") ? { answered: true as const } : {}),
}))

/** Mail too old for the list, which only a search of Gmail finds. */
export const mockOldMail = (now: number): MailRow => ({ id: "gmail:old-trip", app: "gmail", kind: "reply", from: { name: "Alaska Airlines", id: "Alaska Airlines" }, title: "Your trip to Seattle", snippet: "Confirmation HKQWTR", at: now - 400 * 24 * HOUR, url: "https://mail.google.com", mail_kind: "travel", matters: false })
