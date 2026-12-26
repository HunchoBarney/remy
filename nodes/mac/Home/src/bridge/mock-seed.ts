import { daypart } from "../lib/clock"
import type { ActivityItem, AgendaItem, CalEvent, CalendarSource, Confirm, ConnectedApp, Fact, FeedItem, Message, Person, Place, ProactiveSettings, QuickAction, Run, Settings, Suggestion, Task, TaskList, Turn } from "./types"

export type MockMode = "live" | "empty" | "loading" | "offline" | "worst" | "lists" | "connections"

export const MIN = 60_000
export const HOUR = 60 * MIN
const DAY = 24 * HOUR
export const frames = ["desk-1", "desk-2", "desk-3"].map((f) => `${import.meta.env.BASE_URL}frames/${f}.jpg`)

type At = (h: number, m: number, dayOffset?: number) => number
type RawTurn = Omit<Turn, "conversation"> & { conversation?: string }

function conv(turns: RawTurn[]): Turn[] {
  let id = ""
  let last = 0
  return turns.map((turn) => {
    if (!id || turn.at - last > HOUR) id = `c-${turn.at.toString(36)}`
    last = turn.at
    return { ...turn, conversation: turn.conversation ?? id }
  })
}

/** 9:08 this morning, or yesterday's when the preview clock is earlier. */
export function stoppedAt(now: number) {
  const at = new Date(now)
  at.setHours(9, 8, 0, 0)
  return at.getTime() <= now ? at.getTime() : at.getTime() - 86_400_000
}

function seedHistory(now: number, at: At) {
  const facts: Fact[] = [
    { id: "fact-41", source: "saved", kind: "preference", text: "Prefers window seats, never the last row", at: now - 2 * HOUR },
    { id: "fact-40", source: "saved", kind: "person", text: "Maya is your partner; her birthday is March 3", at: now - 26 * HOUR },
    { id: "fact-39", source: "saved", kind: "routine", text: "Gym at 7 am on Mondays, Wednesdays and Fridays", at: now - 3 * 24 * HOUR },
    { id: "fact-38", source: "saved", kind: "place", text: "Office is at 500 Howard St, 4th floor", at: now - 4 * 24 * HOUR },
    { id: "fact-37", source: "saved", kind: "person", text: "Alex Chen runs design at Northwind and prefers email to Slack", at: now - 6 * 24 * HOUR },
    { id: "fact-36", source: "saved", kind: "preference", text: "Coffee: oat flat white, no sugar", at: now - 9 * 24 * HOUR },
    { id: "fact-35", source: "saved", kind: "note", text: "Passport expires in June 2027", at: now - 12 * 24 * HOUR },
    { id: "fact-34", source: "saved", kind: "routine", text: "Plans the week on Sunday evenings", at: now - 14 * 24 * HOUR },
    { id: "fact-33", source: "saved", kind: "place", text: "Favourite dinner spot is Nopa on Divisadero", at: now - 20 * 24 * HOUR },
    { id: "fact-32", source: "saved", kind: "preference", text: "Keeps Spotify on the Focus playlist while working", at: now - 22 * 24 * HOUR },
  ]

  const older = conv([
    { id: "r-201", at: at(18, 40, -1), who: "you", via: "voice", text: "What's on tomorrow?" },
    { id: "r-201:remy", at: at(18, 40, -1) + 4000, who: "remy", text: "Three things: a 1:1 with Priya at 11, the Remy design review at 2:30, and dinner with Maya at 7 at Nopa." },
    { id: "r-202", at: at(18, 42, -1), who: "you", via: "voice", text: "Move the Priya one to the afternoon if she's free" },
    { id: "r-202:remy", at: at(18, 42, -1) + 6000, who: "remy", text: "She's free at 3:30, so I'll move it there in the morning once she's online. I'll tell you when it's done.", actions: [{ tool: "calendar.find_free", app: "Calendar", summary: "Found 3:30 PM free for both of you" }] },
    { id: "r-203", at: at(21, 5, -1), who: "you", via: "typed", text: "remember I like window seats, never the last row" },
    { id: "r-203:remy", at: at(21, 5, -1) + 2000, who: "remy", text: "Got it. I'll pick window seats and skip the last row when I book.", actions: [{ tool: "remember", summary: "Remembered a seat preference" }] },
  ])

  const turns = conv([
    { id: "r-301", at: now - 229 * MIN, who: "you", via: "voice", text: "Hey Remy, move my 1:1 with Priya to 3:30" },
    { id: "r-301:remy", at: now - 228 * MIN, who: "remy", text: "Done. It's at 3:30 PM now and Priya has the update.", actions: [{ tool: "calendar.move", app: "Calendar", summary: "Moved 1:1 with Priya to 3:30 PM", device_id: "mac" }] },
    { id: "r-302", at: now - 200 * MIN, who: "you", via: "voice", text: "Play my focus playlist" },
    { id: "r-302:remy", at: now - 200 * MIN + 3000, who: "remy", text: "Playing Focus on Spotify.", actions: [{ tool: "spotify.play", app: "Spotify", summary: "Played Focus", device_id: "mac" }] },
    { id: "r-303", at: now - 96 * MIN, who: "you", via: "voice", text: "Tell Maya I'm running ten minutes late" },
    { id: "r-303:remy", at: now - 95 * MIN, who: "remy", text: "Sent after your yes: “Running 10 late, sorry!”", actions: [{ tool: "messages.send", app: "Messages", summary: "Sent to Maya" }] },
    { id: "r-304", at: now - 38 * MIN, who: "you", via: "typed", text: "put safari and notes side by side" },
    { id: "r-304:remy", at: now - 38 * MIN + 2000, who: "remy", text: "Safari is on the left, Notes on the right.", actions: [{ tool: "window.tile", app: "Safari", summary: "Tiled Safari and Notes", device_id: "mac" }] },
    { id: "r-306", at: now - 30 * MIN, who: "you", via: "voice", text: "Put some lo-fi on the living room TV" },
    { id: "r-306:remy", at: now - 30 * MIN + 4000, who: "remy", text: "Lofi Girl is playing on the Living Room TV.", actions: [{ tool: "tv.open", app: "YouTube", summary: "Played Lofi Girl on YouTube", device_id: "mac" }] },
    { id: "r-307", at: now - 3 * MIN, who: "you", via: "voice", text: "Export the Q4 deck as a PDF on my PC" },
    { id: "r-307:remy", at: now - 3 * MIN + 3000, who: "remy", text: "Opening it in PowerPoint on your PC now.", actions: [{ tool: "open_app", app: "PowerPoint", summary: "Opened Q4 Review.pptx", device_id: "pc" }] },
    { id: "r-305", at: now - 6 * MIN, who: "you", via: "voice", text: "Compare standing desks under 600 dollars and put the best three in a note" },
    { id: "r-305:remy", at: now - 6 * MIN + 3000, who: "remy", text: "On it. I'm reading reviews in Safari now and will drop the top three in Notes." },
    { id: "r-308", at: now - 2 * MIN, who: "you", via: "voice", text: "How much is it to renew my car registration?" },
    { id: "r-308:remy", at: now - 2 * MIN + 4000, who: "remy", text: "It depends on your car's value and county, so your renewal notice shows the exact amount, according to dmv.ca.gov. Want me to fill in the renewal form? Paying stays with you.", sources: [
      { url: "https://www.dmv.ca.gov/portal/vehicle-registration/registration-fees/", site: "dmv.ca.gov", checked_at: now - 2 * MIN },
    ] },
  ])
  return { facts, older, turns }
}

function seedToday(now: number, at: At) {
  const evening = daypart(now) === "evening"
  const agenda: AgendaItem[] = evening ? [
    { id: "e3", calendar: "mac:home", at: now + 48 * MIN, end: now + 140 * MIN, title: "Dinner with Maya", kind: "event", place: "Nopa" },
    { id: "r2", at: now + 160 * MIN, title: "Call Mom", kind: "reminder" },
    { id: "r3", at: now + 120 * MIN, title: "Put the bins out", kind: "reminder" },
    { id: "e4", calendar: "google:karan@hey.com", at: at(9, 30, 1), end: at(9, 45, 1), title: "Standup", kind: "event", place: "Zoom", link: "zoom.us/j/1201" },
    { id: "e5", calendar: "google:karan@hey.com", at: at(11, 0, 1), end: at(12, 0, 1), title: "Quarterly planning", kind: "event", place: "Office · Room 4B" },
    { id: "e6", calendar: "google:karan@hey.com", at: at(13, 0, 1), end: at(14, 0, 1), title: "Lunch with Jordan", kind: "event", place: "Souvla, Hayes St" },
  ] : [
    { id: "e1", calendar: "google:karan@hey.com", at: now + 9 * MIN, end: now + 54 * MIN, title: "Remy design review", kind: "event", place: "Zoom", link: "zoom.us/j/8812" },
    { id: "e2", calendar: "google:karan@hey.com", at: now + 95 * MIN, end: now + 125 * MIN, title: "Lunch with Jordan", kind: "event", place: "Souvla, Hayes St" },
    { id: "r1", at: now + 150 * MIN, title: "Pick up dry cleaning", kind: "reminder" },
    { id: "e3", calendar: "mac:home", at: now + 230 * MIN, end: now + 320 * MIN, title: "Dinner with Maya", kind: "event", place: "Nopa" },
    { id: "r2", at: now + 290 * MIN, title: "Call Mom", kind: "reminder" },
    { id: "e4", calendar: "google:karan@hey.com", at: at(9, 30, 1), end: at(9, 45, 1), title: "Standup", kind: "event", place: "Zoom", link: "zoom.us/j/1201" },
    { id: "e5", calendar: "google:karan@hey.com", at: at(11, 0, 1), end: at(12, 0, 1), title: "Quarterly planning", kind: "event", place: "Office · Room 4B" },
  ]

  const activity: ActivityItem[] = [
    { id: "a6", at: now - 38 * MIN, app: "Safari", text: "Put Safari and Notes side by side", undoable: false, verified: true },
    { id: "a5", at: now - 95 * MIN, app: "Messages", text: "Sent “Running 10 late, sorry!” to Maya", undoable: false, afterYes: true, verified: true, proof: { label: "View in Messages", url: "messages://maya" } },
    { id: "a4", at: now - 130 * MIN, app: "Remy", text: "Remembered you prefer window seats", undoable: false, verified: true, proof: { label: "Edit", url: "remy://memory" } },
    { id: "a3", at: now - 170 * MIN, app: "Reminders", text: "Added “Renew passport photos” for Saturday", undoable: false, verified: false },
    { id: "a2", at: now - 200 * MIN, app: "Spotify", text: "Played Focus", undoable: false, verified: true },
    { id: "a1", at: now - 228 * MIN, app: "Calendar", text: "Moved 1:1 with Priya to 3:30 PM", undoable: false, verified: true, proof: { label: "Open event", url: "https://calendar.google.com" } },
  ]

  const runs: Run[] = [
    { id: "run-deck", title: "Export the Q4 deck as a PDF", app: "PowerPoint", device: "Karanvir's PC", device_id: "pc", label: "Deck", slot: 2, step: "Saving to Desktop", state: "running", progress: 0.7, started_at: now - 2 * MIN },
    { id: "run-desk", title: "Compare standing desks under $600", app: "Safari", device: "MacBook Pro", device_id: "mac", label: "Desk", slot: 0, step: "Reading Wirecutter's pick", state: "running", progress: 0.42, started_at: now - 6 * MIN, frame: frames[0], stage: { n: 1, of: 4 } },
    { id: "run-nopa", title: "Book a table for two at Nopa, 7 pm", label: "Table", slot: 1, app: "Safari", device: "MacBook Pro", device_id: "mac", step: "Signing in to OpenTable", state: "running", started_at: now - 4 * MIN, stuck: "Stuck on the OpenTable sign-in page for 2 min" },
  ]

  const confirms: Confirm[] = [
    { id: "c-alex", prompt: "Send Alex Chen: “Friday works. 3 pm at the office?”", app: "Mail", kind: "send", expires_at: now + 4 * MIN + 12_000 },
  ]

  const morning = daypart(now) === "morning"
  const time = (ms: number) => new Date(ms).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })
  const suggestions: Suggestion[] = [
    ...(morning ? [{ id: "brief", kind: "brief" as const, title: "Your morning, in 4 things", detail: "Partly cloudy, high 62°F, low 48°F", detail_sources: [{ url: "https://www.met.no/en", site: "MET Norway", checked_at: at(7, 45) }], at: at(8, 0), items: [
      { app: "googlecalendar", title: "Design review at 9:30, then lunch with Jordan at 1", why: "4 meetings today, the first in 9 min" },
      { app: "gmail", title: "Alex is waiting on a time for Friday", why: "Asked 3 h ago", url: "https://mail.google.com" },
      { app: "slack", title: "Priya wants onboarding notes before 4", why: "Mentioned you in #remy-launch", url: "https://slack.com" },
      { app: "linear", title: "REM-212 is due tonight", why: "In progress · High", url: "https://linear.app", due_at: now + 6 * HOUR },
    ], rule: { id: "brief", label: "the morning brief" } }] : []),
    evening
      ? { id: "s-leave", kind: "nudge", title: `Leave by ${time(now + 25 * MIN)} for Nopa`, detail: "Dinner with Maya at 7 · 18 min drive", at: now, expires_at: now + 25 * MIN, offer: { label: "Directions", request: "Open directions to Nopa in Maps" }, rule: { id: "calendar.leave", label: "leave-by times" } }
      : { id: "s-join", kind: "nudge", title: "Design review in 9 min", detail: "Zoom · with Priya, Sam and 3 others", at: now, expires_at: now + 9 * MIN, offer: { label: "Join", request: "Join the Remy design review on Zoom" }, rule: { id: "calendar.join", label: "meeting reminders" } },
    { id: "s-deck", kind: "follow_up", title: "Send Sam the Q4 deck", detail: "You said you would today", at: now - 40 * MIN, offer: { label: "Draft it", request: "Draft a message to Sam with the Q4 deck attached" }, rule: { id: "followup.promises", label: "follow-ups you promised" } },
    { id: "s-replies", kind: "offer", title: "Draft replies to Priya and Alex", detail: "Both asked you something today", why: "You usually answer within a day", at: now - 10 * MIN, offer: { label: "Draft 2", request: "Draft replies to Priya and Alex" }, rule: { id: "offer.drafts", label: "draft offers" } },
    { id: "s-slack", kind: "offer", title: "2 people need you on Slack", detail: "Sam and Priya", why: "3 mentions and direct messages since 7:52 am", at: now - 20 * MIN, catchup: true, rule: { id: "slack.catchup", label: "Slack catch-ups" } },
    { id: "s-lease", kind: "follow_up", title: "Sign Dana's lease renewal", detail: "Due Monday · PDF in Gmail", at: now - 26 * HOUR, offer: { label: "Open PDF", request: "Open the lease renewal from Dana" }, rule: { id: "followup.deadlines", label: "deadline reminders" } },
    { id: "s-planning", kind: "nudge", title: "Answer the planning invite", detail: "Quarterly planning · Thu 10:00", at: now - 5 * HOUR, offer: { label: "Accept", request: "Accept the Quarterly planning invite" }, rule: { id: "calendar.rsvp", label: "invite reminders" } },
    { id: "s-review", kind: "offer", title: "Summarise PR #41 before you review", detail: "maya-dev · 23 files changed", why: "You're the only reviewer and it touches billing", at: now - 2 * HOUR, offer: { label: "Summarise", request: "Summarise PR #41 Per-user homes and billing" }, rule: { id: "offer.summaries", label: "summary offers" } },
    { id: "s-focus", kind: "offer", title: "Block 2–4 PM for REM-212", detail: "Your afternoon is free · due tonight", at: now - 30 * MIN, offer: { label: "Block it", request: "Block 2 to 4 PM today for REM-212" }, rule: { id: "offer.focus", label: "focus-time offers" } },
    { id: "s-jordan", kind: "nudge", title: "Lunch with Jordan moved to Souvla", detail: "Hayes St · 12 min walk", why: "Jordan updated the invite's location an hour ago", at: now - 60 * MIN, offer: { label: "Directions", request: "Open walking directions to Souvla on Hayes St" }, rule: { id: "calendar.changes", label: "event change alerts" } },
    { id: "s-passport", kind: "follow_up", title: "Book passport photos", detail: "On your Reminders for Saturday", why: "CVS on Divisadero has slots Saturday morning", at: now - 3 * HOUR, offer: { label: "Find a slot", request: "Find a passport photo slot on Saturday morning near me" }, rule: { id: "followup.reminders", label: "reminder follow-ups" } },
    { id: "s-cleanup", kind: "offer", title: "About 14,000 promotions and updates in your inbox", detail: "About 1,400 in the last 30 days", at: now - 40 * MIN, offer: { label: "Review cleanup", request: "Clean up my Gmail inbox" }, rule: { id: "gmail.cleanup", label: "Inbox cleanup" } },
    { id: "s-standup", kind: "offer", title: "Write tomorrow's standup notes", detail: "From what you shipped today", why: "You post them most mornings", at: now - 15 * MIN, offer: { label: "Write", request: "Write my standup notes from what I shipped today" }, rule: { id: "offer.standup", label: "standup offers" } },
  ]
  return { agenda, activity, runs, confirms, suggestions }
}

function seedSchedule(now: number, at: At) {
  const calendars: CalendarSource[] = [
    { id: "google:karan@hey.com", name: "karan@hey.com", source: "googlecalendar", account: "Google Calendar", color: "#507EEC", writable: true, shown: true },
    { id: "mac:home", name: "Home", source: "mac", account: "iCloud, on this Mac", color: "#7BB32E", writable: true, shown: true, default: true },
    { id: "mac:family", name: "Family", source: "mac", account: "iCloud, on this Mac (read-only)", color: "#E8A33B", writable: false, shown: true },
    { id: "remy", name: "Remy", source: "remy", account: "Kept by Remy", color: "#E85262", writable: true, shown: true },
  ]
  const lists: TaskList[] = [
    { id: "mac:reminders", name: "Reminders", source: "mac", account: "iCloud, on this Mac", writable: true, default: true },
    { id: "mac:groceries", name: "Groceries", source: "mac", account: "iCloud, on this Mac", writable: true },
    { id: "linear:me", name: "Assigned to me", source: "linear", account: "Northwind", writable: false },
    { id: "todoist:inbox", name: "Inbox", source: "todoist", account: "karan@hey.com", writable: true },
    { id: "asana:remy", name: "Remy launch", source: "asana", account: "Northwind", writable: true },
    { id: "remy", name: "Remy", source: "remy", account: "Kept by Remy", writable: true },
  ]
  const tasks: Task[] = [
    { id: "t1", list: "mac:reminders", title: "Pick up dry cleaning", due: at(17, 30) },
    { id: "t2", list: "mac:reminders", title: "Call Mom", due: at(18, 0) },
    { id: "t3", list: "linear:me", title: "REM-212 Ship the Home window prototype", due: now + 6 * HOUR, url: "https://linear.app", priority: "high" },
    { id: "t4", list: "linear:me", title: "REM-219 Calendar tab: merge EventKit and Composio", due: at(12, 0, 3), url: "https://linear.app", priority: "medium" },
    { id: "t5", list: "todoist:inbox", title: "Renew car registration", due: at(0, 0, -1), due_all_day: true, url: "https://todoist.com", priority: "high" },
    { id: "t6", list: "todoist:inbox", title: "Book flights for Lena's wedding", due: at(0, 0, 6), due_all_day: true, url: "https://todoist.com" },
    { id: "t7", list: "asana:remy", title: "Review onboarding copy with Priya", due: at(16, 0), url: "https://app.asana.com" },
    { id: "t8", list: "asana:remy", title: "Write the launch FAQ", due: at(0, 0, 2), due_all_day: true, url: "https://app.asana.com" },
    { id: "t9", list: "mac:groceries", title: "Oat milk" },
    { id: "t10", list: "mac:groceries", title: "Coffee beans" },
    { id: "t12", list: "remy", title: "Pick a standing desk under $600" },
    { id: "t11", list: "remy", title: "Passport photos", due: at(11, 0, 4), notes: "You said “remind me to get passport photos on Saturday”." },
    { id: "t15", list: "remy", title: "Send tax docs to Lena", due: at(0, 0, 9), due_all_day: true },
    { id: "t13", list: "linear:me", title: "REM-201 Fix wake word false positives", url: "https://linear.app", priority: "low" },
    { id: "t14", list: "mac:reminders", title: "Water the plants", due: at(9, 0), done: true },
  ]
  const events: CalEvent[] = []
  for (let day = -21; day <= 35; day++) {
    const dow = new Date(at(0, 0, day)).getDay()
    if (dow >= 1 && dow <= 5) events.push({ id: `std-${day}`, calendar: "google:karan@hey.com", title: "Standup", start: at(9, 30, day), end: at(9, 45, day), link: "https://zoom.us/j/1201", place: "Zoom" })
    if (dow === 1) events.push({ id: `plan-${day}`, calendar: "google:karan@hey.com", title: "Weekly planning", start: at(11, 0, day), end: at(12, 0, day), place: "Office · Room 4B" })
    if (dow === 3) events.push({ id: `lunch-${day}`, calendar: "google:karan@hey.com", title: "Lunch with Jordan", start: at(13, 0, day), end: at(14, 0, day), place: "Souvla, Hayes St", leave_by: at(12, 48, day), travel: "12 min walk" })
    if (dow === 2 || dow === 4) events.push({ id: `mac:gym-${day}`, calendar: "mac:home", title: "Climbing", start: at(18, 30, day), end: at(20, 0, day), place: "Mission Cliffs", pin: { lat: 37.76118, lon: -122.41207 }, leave_by: at(18, 5, day), travel: "20 min drive" })
    if (dow === 6) events.push({ id: `mac:brunch-${day}`, calendar: "mac:family", title: "Family brunch", start: at(10, 30, day), end: at(12, 0, day), place: "Zazie, Cole St", pin: { lat: 37.76545, lon: -122.44977 } })
    if (dow === 0 && day % 14 === 0) events.push({ id: `mac:call-${day}`, calendar: "mac:family", title: "Call Mom and Dad", start: at(17, 0, day), end: at(17, 30, day), link: "facetime://mom" })
  }
  events.push(
    { id: "design-review", calendar: "google:karan@hey.com", title: "Remy design review", start: now + 40 * MIN, end: now + 85 * MIN, link: "https://zoom.us/j/8812", place: "Zoom" },
    { id: "mac:dentist", calendar: "mac:home", title: "Dentist", start: at(8, 45), end: at(9, 30), place: "Bright Smile Dental, 450 Sutter St" },
    { id: "mac:dinner", calendar: "mac:home", title: "Dinner with Maya", start: at(19, 0), end: at(21, 0), place: "Nopa, Divisadero", pin: { lat: 37.77493, lon: -122.43745 }, leave_by: at(18, 37), travel: "18 min drive, light traffic" },
    { id: "passport", calendar: "remy", title: "Passport photos", start: at(11, 0, 4), end: at(11, 30, 4), place: "CVS, Divisadero", notes: "Added by Remy when you said “remind me to get passport photos on Saturday”." },
    { id: "taxes", calendar: "remy", title: "Send tax docs to Lena", start: at(0, 0, 9), end: at(0, 0, 10), all_day: true },
  )
  return { calendars, events, lists, tasks }
}

function seedHome(now: number, at: At) {
  const proactive: ProactiveSettings = { on: true, brief_at: "08:00", kinds: { nudge: true, follow_up: true, offer: true, brief: true }, muted: [{ id: "calendar.travel", label: "travel-time alerts for Zoom calls" }] }
  const quick: QuickAction[] = [
    { text: "Put Safari and Notes side by side", count: 14, pinned: true },
    { text: "Play my Focus playlist", count: 8 },
    { text: "Check my inbox", count: 6 },
    { text: "Tidy my windows", count: 5 },
  ]

  const settings: Settings = {
    hotkey: "⌃⌥Space",
    wake: { on: true },
    apps: [
      { app: "Microphone", granted: true },
      { app: "Accessibility", granted: true },
      { app: "Screen Recording", granted: false },
      { app: "Automation", granted: true },
      { app: "Location", granted: true },
      { app: "Calendar", granted: true },
      { app: "Reminders", granted: true },
    ],
    account: { name: "Karanvir Kang", home: "Karanvir's home", mac: "Karanvir's MacBook Pro" },
    version: { version: "0.1.2", build: "4" },
    login: "on",
    crash_reports: true,
    floating: true,
    menu_events: true,
    alerts: { notify: true, speak: true, quiet_nights: true, permission: "on", focus_readable: true },
    eyes: { on: false, calibrated: false, camera: globalThis.location?.search.includes("camera=none") ? "unavailable" : "ask" },
    tv: { on: true, revision: "living", tv: { name: "Living Room TV", host: "192.168.1.40", brand: "fire_tv" } },
  }

  const logo = (slug: string) => `https://logos.composio.dev/api/${slug}`
  const apps: ConnectedApp[] = [
    { slug: "gmail", name: "Gmail", logo: logo("gmail"), account: "karan@hey.com", status: "connected" },
    { slug: "slack", name: "Slack", logo: logo("slack"), account: "Northwind", status: "connected" },
    { slug: "googlecalendar", name: "Google Calendar", logo: logo("googlecalendar"), account: "karan@hey.com", status: "connected" },
    { slug: "github", name: "GitHub", logo: logo("github"), account: "karanvir", status: "connected" },
    { slug: "linear", name: "Linear", logo: logo("linear"), account: "Northwind", status: "connected" },
    { slug: "notion", name: "Notion", logo: logo("notion"), status: "needs_auth", error: "Sign-in expired", stopped_at: stoppedAt(now) },
  ]

  const feed: FeedItem[] = [
    { id: "slack:C08:1732", app: "slack", kind: "mention", from: { name: "Priya Raman", handle: "#remy-launch" }, title: "Can you look at the onboarding copy before 4?", snippet: "I left comments on the second screen, mostly the permissions step.", at: now - 38 * MIN, url: "https://slack.com", draft: "Looking now. I'll have notes on the permissions step before 4." },
    { id: "slack:D02:1801", app: "slack", kind: "mention", from: { name: "Sam Lee", handle: "DM" }, title: "Direct message", snippet: "Did the pricing page copy land? Legal wants a look by Wednesday.", at: now - 80 * MIN, url: "https://slack.com" },
    { id: "slack:C08:1802", app: "slack", kind: "mention", from: { name: "Sam Lee", handle: "#remy-launch" }, title: "Can we move the launch review to Thursday?", at: now - 50 * MIN, url: "https://slack.com" },
    { id: "gmail:18f2a", app: "gmail", kind: "reply", from: { name: "Alex Chen" }, title: "Re: Friday design sync", snippet: "Does 3 pm work for you? I can book the big room.", at: now - 3 * HOUR, url: "https://mail.google.com", draft: "3 pm Friday works. Book the big room and I'll be there." },
    { id: "gmail:18f19", app: "gmail", kind: "reply", from: { name: "Dana Whitfield" }, title: "Lease renewal for 2026", snippet: "Attached is the renewal. Please sign by Monday so I can file it.", at: now - 26 * HOUR, due_at: now + 5 * 24 * HOUR, url: "https://mail.google.com", draft: "Thanks Dana, I'll sign it this weekend and send it back Sunday." },
    { id: "github:remy#41", app: "github", kind: "review", from: { name: "maya-dev" }, title: "Per-user homes and billing #41", snippet: "Review requested", at: now - 2 * HOUR, url: "https://github.com", why: "You're the only reviewer requested" },
    { id: "googlecalendar:qp", app: "googlecalendar", kind: "invite", from: { name: "Sam Lee" }, title: "Quarterly planning", at: now - 5 * HOUR, due_at: at(10, 0, 2), end_at: at(11, 30, 2) },
    { id: "linear:REM-212", app: "linear", kind: "due", title: "REM-212 Ship the Home window prototype", snippet: "In progress · High", at: now - 24 * HOUR, due_at: now + 6 * HOUR, url: "https://linear.app" },
  ]

  const place: Place = { city: "San Francisco", region: "California", country: "US", lat: 37.7749, lon: -122.4194, tz: "America/Los_Angeles", source: "ip" }
  return { proactive, quick, settings, apps, feed, place }
}

function contacts() {
  const you: Person = { name: "Karan Kang", you: true }
  const sam: Person = { name: "Sam Lee", handle: "@sam", email: "sam@northwind.co" }
  const priya: Person = { name: "Priya Raman", handle: "@priya", email: "priya@northwind.co" }
  const alex: Person = { name: "Alex Chen", email: "alex@studio-chen.com" }
  const dana: Person = { name: "Dana Whitfield", email: "dana@whitfieldproperty.com" }
  const jordan: Person = { name: "Jordan Park", email: "jordan.park@gmail.com" }
  const mayaDev: Person = { name: "Maya Ortiz", handle: "maya-dev" }
  const svg = (body: string, w: number, h: number) => `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}"><rect width="${w}" height="${h}" fill="#fff"/>${body}</svg>`)}`
  const deckThumb = svg('<rect x="0" y="0" width="320" height="6" fill="#507EEC"/><text x="22" y="60" font-family="Helvetica,Arial" font-size="26" font-weight="700" fill="#111">Q4 Review</text><text x="22" y="84" font-family="Helvetica,Arial" font-size="12" fill="#666">Northwind · Board, December 2026</text><g fill="#507EEC"><rect x="22" y="136" width="26" height="30"/><rect x="58" y="122" width="26" height="44"/><rect x="94" y="112" width="26" height="54"/><rect x="130" y="96" width="26" height="70"/></g><rect x="22" y="166" width="276" height="1" fill="#ddd"/>', 320, 180)
  const leaseThumb = svg('<text x="20" y="34" font-family="Georgia,serif" font-size="13" font-weight="700" fill="#111">Residential Lease Renewal</text><g fill="#d9d9d9"><rect x="20" y="50" width="150" height="4"/><rect x="20" y="60" width="160" height="4"/><rect x="20" y="70" width="140" height="4"/><rect x="20" y="88" width="160" height="4"/><rect x="20" y="98" width="120" height="4"/><rect x="20" y="108" width="155" height="4"/><rect x="20" y="126" width="160" height="4"/><rect x="20" y="136" width="90" height="4"/></g><rect x="20" y="196" width="80" height="1" fill="#999"/><text x="20" y="208" font-family="Helvetica" font-size="7" fill="#999">Tenant signature</text>', 200, 240)
  return { you, sam, priya, alex, dana, jordan, mayaDev, deckThumb, leaseThumb }
}

type Contacts = ReturnType<typeof contacts>

function addMeetings(events: CalEvent[], at: At, { sam, priya, alex, you, mayaDev, jordan }: Contacts) {
  events.push(
    { id: "qplan", calendar: "google:karan@hey.com", title: "Quarterly planning", start: at(10, 0, 2), end: at(11, 30, 2), place: "Office · Room 4B", notes: "1. Q4 retro (Sam)\n2. Q1 roadmap: Remy launch, billing\n3. Hiring plan", attendees: [{ ...sam, organizer: true, status: "yes" }, { ...priya, status: "yes" }, { ...alex, status: "maybe" }, { ...you, status: "pending" }] },
    { id: "boardprep", calendar: "google:karan@hey.com", title: "Board prep with Sam", start: at(14, 0, 2), end: at(14, 30, 2), link: "https://zoom.us/j/4410", place: "Zoom", attendees: [{ ...sam, organizer: true, status: "yes" }, { ...you, status: "yes" }] },
  )
  const geo: Record<string, { lat: number; lon: number }> = { dinner: { lat: 37.77493, lon: -122.43745 }, passport: { lat: 37.77953, lon: -122.43822 } }
  const people: Record<string, CalEvent["attendees"]> = {
    "design-review": [{ ...priya, organizer: true, status: "yes" }, { ...sam, status: "yes" }, { ...alex, status: "yes" }, { ...mayaDev, status: "maybe" }, { name: "Lena Park", status: "pending" }, { ...you, status: "yes" }],
    dinner: [{ name: "Maya", status: "yes" }, { ...you, status: "yes" }],
  }
  for (const e of events) {
    if (geo[e.id]) Object.assign(e, geo[e.id])
    if (people[e.id]) e.attendees = people[e.id]
    if (e.id === "design-review") e.notes = "Walk through Home rev 6: detail cards, the day timeline, and what From Remy shows."
    if (e.id.startsWith("lunch-")) Object.assign(e, { lat: 37.77656, lon: -122.42415, attendees: [{ ...jordan, organizer: true, status: "yes" }, { ...you, status: "yes" }] })
    if (e.id.startsWith("gym-")) Object.assign(e, { lat: 37.76118, lon: -122.41207 })
    if (e.id.startsWith("brunch-")) Object.assign(e, { lat: 37.76545, lon: -122.44977 })
  }
}

function suggestionEvidence(now: number, at: At, lunch: CalEvent | undefined, contacts: Contacts): Record<string, Partial<Suggestion>> {
  const { you, sam, priya, alex, dana, jordan, mayaDev, deckThumb, leaseThumb } = contacts
  return {
    "s-slack": {
      source: [
        { from: sam, at: now - 80 * MIN, app: "slack", where: "DM", text: "Did the pricing page copy land? Legal wants a look by Wednesday.", url: "https://slack.com" },
        { from: sam, at: now - 50 * MIN, app: "slack", where: "#remy-launch", text: "Can we move the launch review to Thursday?", url: "https://slack.com" },
        { from: priya, at: now - 38 * MIN, app: "slack", where: "#remy-launch", text: "Can you look at the onboarding copy before 4? I left comments on the second screen, mostly the permissions step.", url: "https://slack.com" },
      ],
    },
    "s-deck": {
      source: [
        { from: sam, at: now - 3 * HOUR, app: "slack", where: "DM", text: "Can you send me the Q4 deck before board prep on Friday? Want to go through the revenue slides first.", url: "https://slack.com" },
        { from: you, at: now - 2 * HOUR - 38 * MIN, app: "slack", where: "DM", text: "Yep, I'll send the deck today.", url: "https://slack.com" },
      ],
      files: [{ name: "Q4 Review — Northwind", kind: "slides", app: "googledrive", where: "Drive › Northwind › Board", pages: 24, size: 8_400_000, modified: now - 20 * HOUR, url: "https://drive.google.com", preview: deckThumb }],
      draft: { app: "slack", to: [sam], text: "Here's the Q4 deck. Revenue is on slides 6–9, happy to walk through it before Friday." },
      related: [
        { kind: "event", app: "googlecalendar", title: "Board prep with Sam", at: at(14, 0, 2), meta: "30 min · Zoom" },
        { kind: "thread", app: "slack", title: "Q3 numbers", at: now - 27 * DAY, meta: "DM · 12 messages" },
      ],
      offer: { label: "Send", request: "Send Sam the Q4 deck in Slack" },
    },
    "s-replies": {
      source: [
        { from: priya, at: now - 38 * MIN, app: "slack", where: "#remy-launch", text: "Can you look at the onboarding copy before 4? I left comments on the second screen, mostly the permissions step.", url: "https://slack.com" },
        { from: alex, at: now - 3 * HOUR, app: "gmail", where: "Re: Friday design sync", text: "Does 3 pm work for you? I can book the big room.", url: "https://mail.google.com" },
      ],
    },
    "s-lease": {
      source: [{ from: dana, at: now - 26 * HOUR, app: "gmail", where: "Lease renewal for 2026", text: "Hi Karan, attached is the renewal for 2026. Rent stays at $3,150. Please sign by Monday so I can file it.", url: "https://mail.google.com" }],
      files: [{ name: "Lease renewal 2026.pdf", kind: "pdf", app: "gmail", where: "Attachment from Dana Whitfield", pages: 6, size: 412_000, url: "https://mail.google.com", preview: leaseThumb }],
      related: [{ kind: "thread", app: "gmail", title: "Lease renewal for 2025", at: now - 378 * DAY, meta: "You signed it in 2 days" }],
    },
    "s-review": {
      why: undefined,
      source: [{ from: mayaDev, at: now - 2 * HOUR, app: "github", where: "remy#41", text: "Adds per-user homes and moves billing to Stripe metered usage. Would love a second pair of eyes on the webhook retries.", url: "https://github.com" }],
      related: [
        { kind: "pr", app: "github", title: "billing/stripe.ts", at: now - 2 * HOUR, meta: "+212 −40" },
        { kind: "pr", app: "github", title: "billing/webhooks.ts", at: now - 2 * HOUR, meta: "+148 −31" },
        { kind: "pr", app: "github", title: "homes/provision.ts", at: now - 2 * HOUR, meta: "+96 −12" },
        { kind: "pr", app: "github", title: "20 more files", at: now - 2 * HOUR, meta: "+311 −64" },
      ],
    },
    "s-jordan": {
      why: undefined,
      source: [{ from: jordan, at: now - HOUR, app: "googlecalendar", where: "Lunch with Jordan", text: "Moved lunch from Tartine Manufactory to Souvla on Hayes St." }],
      event: lunch?.id,
      place: { name: "Souvla, Hayes St", lat: 37.77656, lon: -122.42415 },
    },
    "s-passport": {
      why: undefined,
      source: [{ from: you, at: now - 3 * HOUR, app: "remy", where: "Said to Remy", text: "Remind me to get passport photos on Saturday." }],
      place: { name: "CVS Pharmacy, Divisadero St", lat: 37.77953, lon: -122.43822 },
      related: [{ kind: "event", app: "googlemaps", title: "CVS Pharmacy, Divisadero St", at: at(9, 30, 4), meta: "Open slots Sat 9:30, 10:15, 11:00 · 6 min walk" }],
    },
    "s-focus": {
      event: "design-review",
      related: [{ kind: "task", app: "linear", title: "REM-212 Ship the Home window prototype", at: now + 6 * HOUR, meta: "Due tonight · High" }],
    },
    "s-planning": {
      source: [{ from: sam, at: now - 5 * HOUR, app: "googlecalendar", where: "Invitation", text: "Quarterly planning, Thu 10:00–11:30 AM in Room 4B. Agenda in the invite." }],
      event: "qplan",
    },
    "s-standup": {
      why: undefined,
      related: [
        { kind: "pr", app: "github", title: "#38 Wake word: fewer false positives", at: now - 5 * HOUR, meta: "Merged" },
        { kind: "pr", app: "github", title: "#39 Calendar: EventKit half on the node", at: now - 3 * HOUR, meta: "Merged" },
        { kind: "pr", app: "github", title: "#40 Weather from the brain cache", at: now - 70 * MIN, meta: "Merged" },
      ],
      draft: { app: "slack", to: [{ name: "#standup" }], text: "Yesterday: merged #38 (wake word false positives), #39 (EventKit calendar on the node) and #40 (weather cache).\nToday: REM-212, the Home window prototype." },
      offer: { label: "Post", request: "Post my standup notes in #standup" },
    },
    "s-join": { event: "design-review" },
    "s-leave": { event: "dinner", place: { name: "Nopa, Divisadero St", lat: 37.77493, lon: -122.43745 } },
  }
}

function prepareSuggestions(now: number, mode: MockMode, suggestions: Suggestion[], evidence: Record<string, Partial<Suggestion>>) {
  for (const s of suggestions) if (evidence[s.id]) Object.assign(s, evidence[s.id])
  const cited: Record<string, Message> = {
    "s-focus": { from: { name: "Linear" }, text: "REM-212 is due tonight", app: "linear", at: now - 20 * HOUR },
    "s-review": { from: { name: "maya-dev" }, text: "Could you review #41?", app: "github", at: now - 2 * HOUR },
    "s-standup": { from: { name: "You", you: true }, text: "Merged #38, #39 and #40", app: "github", at: now - 70 * MIN },
    "s-passport": { from: { name: "You", you: true }, text: "Remind me about passport photos", app: "remy", at: now - 3 * HOUR },
    "s-jordan": { from: { name: "Jordan" }, text: "Moved lunch to Souvla on Hayes St", app: "googlecalendar", at: now - HOUR },
  }
  for (const s of suggestions) if (cited[s.id] && !s.source?.length) s.source = [cited[s.id]]
  const drop = new Set(["s-leave", "s-join", "s-planning", "s-deck", "s-lease", "s-replies"])
  if (mode === "lists") drop.delete("s-deck")
  const order = ["brief", "s-cleanup", "s-focus", "s-review", "s-standup", "s-passport", "s-jordan"]
  const kept = suggestions.filter((s) => !drop.has(s.id)).sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id))
  suggestions.splice(0, suggestions.length, ...kept)
}

function prepareFeed(now: number, at: At, feed: FeedItem[], deck: Partial<Suggestion>, contacts: Contacts) {
  const { you, sam, priya, alex, dana, jordan, mayaDev, leaseThumb } = contacts
  const threads: Record<string, Partial<FeedItem>> = {
    "slack:C08:1732": {
      thread: [
        { from: priya, at: now - 52 * MIN, app: "slack", where: "#remy-launch", text: "Pushed onboarding v3 to the Figma file, second screen is the permissions step." },
        { from: priya, at: now - 38 * MIN, app: "slack", where: "#remy-launch", text: "@karan can you look at the onboarding copy before 4? I left comments on the second screen, mostly the permissions step." },
      ],
      history: [{ kind: "thread", app: "slack", title: "Onboarding v2 feedback", at: now - DAY, meta: "#remy-launch · 9 replies" }, { kind: "task", app: "asana", title: "Review onboarding copy with Priya", at: at(16, 0), meta: "Asana · due 4:00 PM" }],
    },
    "gmail:18f2a": {
      thread: [
        { from: you, at: now - 2 * DAY, app: "gmail", text: "Could we move the design sync to Friday? Thursday is planning all morning." },
        { from: alex, at: now - 3 * HOUR, app: "gmail", text: "Sure. Does 3 pm work for you? I can book the big room." },
      ],
      history: [{ kind: "thread", app: "gmail", title: "Design crit notes", at: now - 6 * DAY, meta: "4 messages" }, { kind: "event", app: "googlecalendar", title: "Design sync", at: now - 7 * DAY, meta: "Last Thursday" }],
    },
    "gmail:18f19": {
      thread: [{ from: dana, at: now - 26 * HOUR, app: "gmail", text: "Hi Karan, attached is the renewal for 2026. Rent stays at $3,150. Please sign by Monday so I can file it." }],
      files: [{ name: "Lease renewal 2026.pdf", kind: "pdf", app: "gmail", where: "Attachment", pages: 6, size: 412_000, url: "https://mail.google.com", preview: leaseThumb }],
      history: [{ kind: "thread", app: "gmail", title: "Lease renewal for 2025", at: now - 378 * DAY, meta: "You signed it in 2 days" }, { kind: "thread", app: "gmail", title: "Dishwasher repair", at: now - 41 * DAY, meta: "3 messages" }],
    },
    "github:remy#41": {
      thread: [{ from: mayaDev, at: now - 2 * HOUR, app: "github", where: "remy#41", text: "Adds per-user homes and moves billing to Stripe metered usage. Would love a second pair of eyes on the webhook retries." }],
      history: [{ kind: "pr", app: "github", title: "#37 Home provisioning", at: now - 9 * DAY, meta: "You approved" }],
    },
    "googlecalendar:qp": {
      thread: [{ from: sam, at: now - 5 * HOUR, app: "googlecalendar", text: "Quarterly planning, Thu 10:00–11:30 AM in Room 4B. Agenda in the invite." }],
    },
    "linear:REM-212": {
      thread: [{ from: priya, at: now - 20 * HOUR, app: "linear", text: "Moved to In progress. Owner wants the rev 6 preview before the PR." }],
    },
  }
  for (const f of feed) if (threads[f.id]) Object.assign(f, threads[f.id])
  const mike: Person = { name: "Mike Alvarez", email: "mike@alvarezbuild.com" }
  feed.push(
    { id: "promise:sam-deck", app: "slack", kind: "promised", from: sam, title: "Send Sam the Q4 deck", snippet: "You: “Yep, I'll send the deck today.”", at: now - 2 * HOUR - 38 * MIN, sent_at: now - 2 * HOUR - 38 * MIN, url: "https://slack.com", thread: deck.source, files: deck.files, history: deck.related, draft: deck.draft!.text, rank: 2, chip: "said today" },
    { id: "gmail:waiting-mike", app: "gmail", kind: "waiting", from: mike, title: "Kitchen quote, final numbers?", snippet: "You: “Can you send the final numbers by Wednesday?”", at: now - 3 * DAY, sent_at: now - 3 * DAY, url: "https://mail.google.com", thread: [{ from: you, at: now - 3 * DAY, app: "gmail", text: "Hi Mike, thanks for coming by. Can you send the final numbers for the kitchen by Wednesday? We'd like to start in January." }], draft: "Hi Mike, just checking in on the kitchen quote. Still hoping to lock it in this week.", history: [{ kind: "thread", app: "gmail", title: "Kitchen walkthrough", at: now - 9 * DAY, meta: "5 messages" }], rank: 6, chip: "no reply 3 d" },
    { id: "slack:waiting-jordan", app: "slack", kind: "waiting", from: jordan, title: "Which weekend works for the cabin?", snippet: "You: “Which weekend in January works for the cabin?”", at: now - 2 * DAY, sent_at: now - 2 * DAY, url: "https://slack.com", thread: [{ from: you, at: now - 2 * DAY, app: "slack", where: "DM", text: "Which weekend in January works for the cabin? I can do the 10th or the 17th." }], draft: "Bumping this: 10th or 17th for the cabin? I'll book once you pick.", rank: 7, chip: "no reply 2 d" },
    { id: "figma:comments", app: "figma", kind: "mention", from: { name: "Figma" }, title: "3 new comments on Onboarding v3", snippet: "Priya, Sam and Alex commented", at: now - 50 * MIN, url: "https://figma.com", bundle: true, rank: 20 },
    { id: "vercel:deploy", app: "vercel", kind: "assigned", from: { name: "Vercel" }, title: "Preview deployment ready: remy-site", snippet: "Branch home-rev6 · 2 min build", at: now - 70 * MIN, url: "https://vercel.com", bundle: true, rank: 21 },
  )
  const ranks: Record<string, Partial<FeedItem>> = {
    "slack:C08:1732": { rank: 1, chip: "due 4 PM" },
    "gmail:18f19": { rank: 3, chip: "$3,150 · due Mon" },
    "gmail:18f2a": { rank: 4, chip: "waiting 3 h" },
    "github:remy#41": { rank: 19, bundle: true },
    "googlecalendar:qp": { rank: 30 },
  }
  for (const f of feed) if (ranks[f.id]) Object.assign(f, ranks[f.id])
}

function prepareTasks(now: number, tasks: Task[], { you, priya }: Contacts) {
  const taskMore: Record<string, Partial<Task>> = {
    t3: { subtasks: [{ title: "Detail card", done: true }, { title: "Two Home directions", done: true }, { title: "Deploy rev 6 preview" }, { title: "Owner review" }], links: [{ title: "REM-212 in Linear", url: "https://linear.app", app: "linear" }, { title: "Home rev 6 in Figma", url: "https://figma.com", app: "figma" }], notes: "Ship the Home window prototype behind the preview URL first." },
    t7: { source: { from: priya, at: now - 38 * MIN, app: "slack", where: "#remy-launch", text: "Can you look at the onboarding copy before 4?" }, links: [{ title: "Onboarding v3", url: "https://figma.com", app: "figma" }] },
    t11: { source: { from: you, at: now - 3 * HOUR, app: "remy", where: "Said to Remy", text: "Remind me to get passport photos on Saturday." }, notes: undefined },
    t5: { links: [{ title: "DMV renewal", url: "https://www.dmv.ca.gov", app: "safari" }] },
  }
  for (const t of tasks) if (taskMore[t.id]) Object.assign(t, taskMore[t.id])
}

export function seed(now: number, mode: MockMode = "live") {
  const today = new Date(now)
  const at = (h: number, m: number, dayOffset = 0) => new Date(today.getFullYear(), today.getMonth(), today.getDate() + dayOffset, h, m).getTime()

  const { facts, older, turns } = seedHistory(now, at)
  const { agenda, activity, runs, confirms, suggestions } = seedToday(now, at)
  const { calendars, events, lists, tasks } = seedSchedule(now, at)
  const { proactive, quick, settings, apps, feed, place } = seedHome(now, at)
  const people = contacts()
  const lunch = events.find((e) => e.id.startsWith("lunch-") && e.start > now - 7 * DAY && e.start < now + 7 * DAY)
  addMeetings(events, at, people)
  const evidence = suggestionEvidence(now, at, lunch, people)
  prepareSuggestions(now, mode, suggestions, evidence)
  prepareTasks(now, tasks, people)
  const deck = evidence["s-deck"]
  prepareFeed(now, at, feed, deck, people)
  for (const e of events) {
    if (e.id === "design-review") e.prep = [{ kind: "thread", app: "gmail", title: "Re: Home rev 6 feedback", at: now - 3 * HOUR, meta: "Priya Raman", url: "https://mail.google.com" }, { kind: "thread", app: "slack", title: "Onboarding v3 notes", at: now - 52 * MIN, meta: "#remy-launch · Priya" }, { kind: "thread", app: "figma", title: "Home rev 6", at: now - 2 * HOUR, meta: "Figma · edited 2 h ago", url: "https://figma.com" }]
    if (e.id === "dinner") e.prep = [{ kind: "thread", app: "opentable", title: "Nopa, table for 2", at: now - DAY, meta: "Confirmation #4471" }]
    if (e.id === "boardprep") e.prep = deck.files!.map((f) => ({ kind: "thread" as const, app: f.app, title: f.name, at: f.modified ?? now, meta: "24 slides" }))
  }

  return { facts, older, turns, agenda, activity, runs, confirms, suggestions, proactive, quick, settings, apps, feed, place, calendars, events, lists, tasks }
}
