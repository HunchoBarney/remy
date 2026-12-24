import { clock, daypart } from "../lib/clock"
import { brainWeather } from "./mock-weather"
import { dayScene, sampleWeather } from "./mock-day"
import { mockMailOffers, mockMailUpdates } from "./mock-mail"
import { mockOldMail, mockRecentMail } from "./mock-recent"
import { active } from "./connections"
import { worstCase } from "./mock-worst"
import type { NewEvent, Mark, NewTask, Task, TaskList, ActivityItem, AgendaItem, Bridge, CalEvent, CalendarSource, Confirm, ConnectedApp, Device, DeviceState, Fact, FeedItem, Inbound, MailRow, Message, Outbound, Person, Place, PlanUsage, ProactiveSettings, QuickAction, Run, ScanFrame, Settings, Suggestion, TaughtSender, Turn, Tv, TvPairState } from "./types"

export type MockMode = "live" | "empty" | "loading" | "offline" | "worst" | "lists" | "connections"
/** The connection scan the preview plays after Gmail connects. */
export const scanScenes = [["running", "Looking, then finds 3"], ["found", "Found offers"], ["nothing", "Found nothing"], ["partial", "Partial, can retry"], ["failed", "Failed, can retry"]] as const

/** A Pro home this month at the given share of its budget, with Live minutes a little behind; ?plan=trial makes it a trial with 5 days left. */
function planUsage(percent: number, month = new Date(clock()).toISOString().slice(0, 7)): PlanUsage {
  const trial = globalThis.location?.search.includes("plan=trial")
  const limit = trial ? 900 : 6000
  const minutes = trial ? 90 : 700
  return { plan: trial ? "trial" : "pro", month, budget: { cents: Math.round((limit * percent) / 100), limit }, today: { cents: 140, guard: 600 }, speed: { cents: 0, allowance: 150 }, tasks: Math.round(percent * 1.4), percent, live: { seconds: Math.round(minutes * 60 * percent * 0.0068), limit: minutes * 60 }, ends_at: trial ? clock() + 4.6 * 86_400_000 : undefined }
}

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

const MIN = 60_000
const HOUR = 60 * MIN
/** Fixture drive times by place, in minutes, standing in for the Mac's Apple Maps ETA. */
const drives: Record<string, number> = { "450 Sutter St": 22, "Souvla": 12, "Mission Cliffs": 20, "Nopa": 18, "Zazie": 15, "CVS": 9, "Room 4B": 25 }

/** Events on other days, which only a ⌘K search reaches. */
const farEvents = (now: number, calendar: string): CalEvent[] => ([
  [-210, "Dentist cleaning", "450 Sutter St"], [34, "Dentist follow-up", "450 Sutter St"], [-40, "Dinner with Jordan", "Nopa"], [12, "Dinner with Jordan", "Zazie"], [430, "Lease renewal dinner", "Souvla"],
] as const).map(([days, title, place], n) => {
  const today = new Date(now)
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate() + days, 18).getTime()
  return { id: `googlecalendar:far-${n}`, calendar, title, place, start, end: start + HOUR }
})

/** 9:08 this morning, or yesterday's when the preview clock is earlier. */
function stoppedAt(now: number) {
  const at = new Date(now)
  at.setHours(9, 8, 0, 0)
  return at.getTime() <= now ? at.getTime() : at.getTime() - 86_400_000
}

function seed(now: number, mode: MockMode = "live") {
  const today = new Date(now)
  const at = (h: number, m: number, dayOffset = 0) => new Date(today.getFullYear(), today.getMonth(), today.getDate() + dayOffset, h, m).getTime()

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
  const calendars: CalendarSource[] = [
    { id: "google:karan@hey.com", name: "karan@hey.com", source: "googlecalendar", account: "Google Calendar", color: "#507EEC", writable: true, shown: true },
    { id: "mac:home", name: "Home", source: "mac", account: "iCloud, on this Mac", color: "#7BB32E", writable: true, shown: true, default: true },
    { id: "mac:family", name: "Family", source: "mac", account: "iCloud, on this Mac (read-only)", color: "#E8A33B", writable: false, shown: true },
    { id: "remy", name: "Remy", source: "remy", account: "Kept by Remy", color: "#E85262", writable: true, shown: true },
  ]
  const lists: TaskList[] = [
    { id: "mac:reminders", name: "Reminders", source: "mac", account: "iCloud, on this Mac", writable: true, default: true },
    { id: "mac:groceries", name: "Groceries", source: "mac", account: "iCloud, on this Mac", writable: true },
    { id: "linear:me", name: "Assigned to me", source: "linear", account: "Northwind", writable: true },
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

  const you: Person = { name: "Karan Kang", you: true }
  const sam: Person = { name: "Sam Lee", handle: "@sam", email: "sam@northwind.co" }
  const priya: Person = { name: "Priya Raman", handle: "@priya", email: "priya@northwind.co" }
  const alex: Person = { name: "Alex Chen", email: "alex@studio-chen.com" }
  const dana: Person = { name: "Dana Whitfield", email: "dana@whitfieldproperty.com" }
  const jordan: Person = { name: "Jordan Park", email: "jordan.park@gmail.com" }
  const mayaDev: Person = { name: "Maya Ortiz", handle: "maya-dev" }
  const DAY = 24 * HOUR
  const svg = (body: string, w: number, h: number) => `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}"><rect width="${w}" height="${h}" fill="#fff"/>${body}</svg>`)}`
  const deckThumb = svg('<rect x="0" y="0" width="320" height="6" fill="#507EEC"/><text x="22" y="60" font-family="Helvetica,Arial" font-size="26" font-weight="700" fill="#111">Q4 Review</text><text x="22" y="84" font-family="Helvetica,Arial" font-size="12" fill="#666">Northwind · Board, December 2026</text><g fill="#507EEC"><rect x="22" y="136" width="26" height="30"/><rect x="58" y="122" width="26" height="44"/><rect x="94" y="112" width="26" height="54"/><rect x="130" y="96" width="26" height="70"/></g><rect x="22" y="166" width="276" height="1" fill="#ddd"/>', 320, 180)
  const leaseThumb = svg('<text x="20" y="34" font-family="Georgia,serif" font-size="13" font-weight="700" fill="#111">Residential Lease Renewal</text><g fill="#d9d9d9"><rect x="20" y="50" width="150" height="4"/><rect x="20" y="60" width="160" height="4"/><rect x="20" y="70" width="140" height="4"/><rect x="20" y="88" width="160" height="4"/><rect x="20" y="98" width="120" height="4"/><rect x="20" y="108" width="155" height="4"/><rect x="20" y="126" width="160" height="4"/><rect x="20" y="136" width="90" height="4"/></g><rect x="20" y="196" width="80" height="1" fill="#999"/><text x="20" y="208" font-family="Helvetica" font-size="7" fill="#999">Tenant signature</text>', 200, 240)
  const lunch = events.find((e) => e.id.startsWith("lunch-") && e.start > now - 7 * DAY && e.start < now + 7 * DAY)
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
  const evidence: Record<string, Partial<Suggestion>> = {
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
  for (const s of suggestions) if (evidence[s.id]) Object.assign(s, evidence[s.id])
  const cited: Record<string, Message> = {
    "s-focus": { from: { name: "Linear" }, text: "REM-212 is due tonight", app: "linear", at: now - 20 * HOUR },
    "s-review": { from: { name: "maya-dev" }, text: "Could you review #41?", app: "github", at: now - 2 * HOUR },
    "s-standup": { from: { name: "You", you: true }, text: "Merged #38, #39 and #40", app: "github", at: now - 70 * MIN },
    "s-passport": { from: { name: "You", you: true }, text: "Remind me about passport photos", app: "remy", at: now - 3 * HOUR },
    "s-jordan": { from: { name: "Jordan" }, text: "Moved lunch to Souvla on Hayes St", app: "googlecalendar", at: now - HOUR },
  }
  for (const s of suggestions) if (cited[s.id] && !s.source?.length) s.source = [cited[s.id]]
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
  const taskMore: Record<string, Partial<Task>> = {
    t3: { subtasks: [{ title: "Detail card", done: true }, { title: "Two Home directions", done: true }, { title: "Deploy rev 6 preview" }, { title: "Owner review" }], links: [{ title: "REM-212 in Linear", url: "https://linear.app", app: "linear" }, { title: "Home rev 6 in Figma", url: "https://figma.com", app: "figma" }], notes: "Ship the Home window prototype behind the preview URL first." },
    t7: { source: { from: priya, at: now - 38 * MIN, app: "slack", where: "#remy-launch", text: "Can you look at the onboarding copy before 4?" }, links: [{ title: "Onboarding v3", url: "https://figma.com", app: "figma" }] },
    t11: { source: { from: you, at: now - 3 * HOUR, app: "remy", where: "Said to Remy", text: "Remind me to get passport photos on Saturday." }, notes: undefined },
    t5: { links: [{ title: "DMV renewal", url: "https://www.dmv.ca.gov", app: "safari" }] },
  }
  for (const t of tasks) if (taskMore[t.id]) Object.assign(t, taskMore[t.id])

  const mike: Person = { name: "Mike Alvarez", email: "mike@alvarezbuild.com" }
  const deck = evidence["s-deck"]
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
  const drop = new Set(["s-leave", "s-join", "s-planning", "s-deck", "s-lease", "s-replies"])
  if (mode === "lists") drop.delete("s-deck")
  const order = ["brief", "s-cleanup", "s-focus", "s-review", "s-standup", "s-passport", "s-jordan"]
  const kept = suggestions.filter((s) => !drop.has(s.id)).sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id))
  suggestions.splice(0, suggestions.length, ...kept)
  for (const e of events) {
    if (e.id === "design-review") e.prep = [{ kind: "thread", app: "gmail", title: "Re: Home rev 6 feedback", at: now - 3 * HOUR, meta: "Priya Raman", url: "https://mail.google.com" }, { kind: "thread", app: "slack", title: "Onboarding v3 notes", at: now - 52 * MIN, meta: "#remy-launch · Priya" }, { kind: "thread", app: "figma", title: "Home rev 6", at: now - 2 * HOUR, meta: "Figma · edited 2 h ago", url: "https://figma.com" }]
    if (e.id === "dinner") e.prep = [{ kind: "thread", app: "opentable", title: "Nopa, table for 2", at: now - DAY, meta: "Confirmation #4471" }]
    if (e.id === "boardprep") e.prep = deck.files!.map((f) => ({ kind: "thread" as const, app: f.app, title: f.name, at: f.modified ?? now, meta: "24 slides" }))
  }

  return { facts, older, turns, agenda, activity, runs, confirms, suggestions, proactive, quick, settings, apps, feed, place, calendars, events, lists, tasks }
}

const frames = ["desk-1", "desk-2", "desk-3"].map((f) => `${import.meta.env.BASE_URL}frames/${f}.jpg`)
const deskSteps = ["Reading Wirecutter's pick", "Checking prices on Amazon", "Reading r/StandingDesk", "Writing the note"]

const mockTvs: Tv[] = [
  { name: "Living Room TV", host: "192.168.1.246", brand: "fire_tv" },
  { name: "Bedroom Fire TV", host: "192.168.1.154", brand: "fire_tv" },
  { name: "Den Roku", host: "192.168.1.60", brand: "roku" },
  { name: "Bedroom Google TV", host: "192.168.1.80", brand: "google_tv" },
]

const MIN_ = 60_000
const tracks = ["Deep Focus", "Brain Food", "Peaceful Piano", "Lo-Fi Beats"]
/** A typical home: this Mac, a PC that's on, an iPhone asleep for 4 minutes. The TV is the Mac's paired TV (settings.tv), not a device. */
function homeDevices(): Device[] {
  const now = clock()
  return [
    { id: "mac", kind: "mac", name: "Karanvir's MacBook Pro", online: true, this: true, linked_at: now - 41 * 86_400_000 },
    { id: "pc", kind: "windows", name: "Karanvir's PC", computer: "KARANVIR-PC", online: true, linked_at: now - 2 * 86_400_000 },
    { id: "phone", kind: "ios", name: "Karanvir's iPhone", online: false, seen_at: now - 4 * MIN_, linked_at: now - 9 * 86_400_000 },
  ]
}
/** The Fire TV reads and sets a level out of 15; the Mac plays Spotify. */
function homeStates(): Record<string, DeviceState> {
  return {
    tv: { device_id: "tv", playing: { app: "YouTube", title: "lofi hip hop radio – beats to relax/study to" }, volume: { level: 6, max: 15, muted: false }, power: true, can: { playback: true, volume: "level", mute: "state", power: true } },
    mac: { device_id: "mac", playing: { app: "Spotify", title: "Deep Focus", paused: true }, volume: { level: 42, max: 100 }, can: { playback: true, skip: true, volume: "level", mute: "state" } },
  }
}

export class MockBrain implements Bridge {
  private listeners = new Set<(message: Inbound) => void>()
  private timers = new Set<ReturnType<typeof setTimeout>>()
  private data = seed(clock())
  private checkedMail = false
  /** The brain prefetches weather after ready; the preview starts it as the page loads. */
  private gallery = typeof location !== "undefined" && new URLSearchParams(location.search).get("gallery") === "notes"
  private prefetched = this.gallery || import.meta.env.MODE === "day-strip" ? null : brainWeather(this.data.place).catch(() => null)
  private learning = true
  private hidden = new Set<string>()
  private parked = new Map<string, Suggestion>()
  private drafted = new Set<string>()
  private muted: { app: string; id: string; name: string }[] = []
  private taught: (TaughtSender & { item: string; was?: boolean })[] = []
  private taughtSenders(): TaughtSender[] {
    return [...new Set(this.taught.map(({ id }) => id))].flatMap((id) => {
      const [last, earlier] = this.taught.filter((one) => one.id === id).reverse()
      return earlier && last.needs === earlier.needs ? [{ box: last.box, app: last.app, id, name: last.name, needs: last.needs }] : []
    })
  }
  private mailRows() {
    const said = new Map(this.taught.map(({ item, needs }) => [item, needs]))
    return mockRecentMail(clock()).map((row): MailRow => said.has(row.id) ? { ...row, matters: said.get(row.id)!, reply_expected: said.get(row.id) ? row.reply_expected : false, ...(said.get(row.id) ? { needed: "said" as const } : {}) } : row)
  }
  private calRange = { from: 0, to: 0 }
  private calendarDelete?: { confirm: string; event: Pick<CalEvent, "id" | "calendar"> }
  private feedItems() {
    const said = new Map(this.taught.map(({ item, needs }) => [item, needs]))
    const added = this.mailRows().filter((row) => row.needed && !this.hidden.has(row.id)).map((row): FeedItem => ({ ...row, reply_expected: undefined, why: "You said this needs you", rank: -1 }))
    return [...added, ...this.data.feed].filter((f) => said.get(f.id) !== false && !this.hidden.has(f.id) && !this.muted.some((m) => m.app === f.app && m.id === (f.from?.id ?? f.from?.name))).map((f) => (this.drafted.has(f.id) || f.kind === "waiting" || f.kind === "promised" ? f : { ...f, draft: undefined }))
  }
  private cardMade = new Map<string, string>()

  /** A card's calendar add, answered the way each half answers it: the Mac with its event id, the brain with an activity id. */
  private cardEvent(id: string, fields: NewEvent, recheck = false) {
    const d = this.data
    const mac = fields.calendar.startsWith("mac:")
    const ref = fields.notes?.match(/Remy ref [0-9a-f]{6}/)?.[0]
    const same = d.events.find((e) => e.calendar === fields.calendar && e.title.trim().toLowerCase() === fields.title.trim().toLowerCase() && e.start === fields.start && e.end === fields.end
      && (!ref || e.notes?.includes(ref)))
    const receipt = recheck ? { request: id } : {}
    if (same) return this.emit({ type: "ok", id, made: { ...receipt, ...(mac ? { id: same.id } : {}), activity: `a-${same.id}`, existing: true, verified: true, undo: false } }, 220)
    const event: CalEvent = { ...fields, id: `${mac ? "mac:" : ""}ev-${clock()}-${Math.random().toString(36).slice(2, 6)}` }
    d.events = [...d.events, event]
    const activity = `a-${event.id}`
    this.cardMade.set(activity, event.id)
    this.addActivity({ id: activity, at: clock(), app: mac ? "Calendar" : "Remy", text: `Added “${event.title}”`, undoable: false, verified: true })
    this.emit({ type: "ok", id, made: { ...receipt, ...(mac ? { id: event.id } : {}), activity, verified: true, undo: !recheck || fields.calendar === "remy" } }, 220)
    this.emitCalendar(undefined, 0)
  }

  private cardTask(id: string, fields: NewTask) {
    const d = this.data
    const mac = fields.list.startsWith("mac:")
    const { alert: _alert, ...rest } = fields
    const task: Task = { ...rest, id: `${mac ? "mac:" : ""}task-${clock()}-${Math.random().toString(36).slice(2, 6)}` }
    d.tasks = [...d.tasks, task]
    const activity = `a-${task.id}`
    this.cardMade.set(activity, task.id)
    this.addActivity({ id: activity, at: clock(), app: mac ? "Reminders" : "Remy", text: `Added “${task.title}”`, undoable: false, verified: true })
    this.emit({ type: "ok", id, made: { ...(mac ? { id: task.id } : {}), activity, verified: true, undo: true } }, 220)
    this.emit({ type: "tasks", lists: d.lists, tasks: d.tasks }, 0)
  }

  private emitCalendar(id?: string, delay = 260, checkToday = false, deleted?: true) {
    const { from, to } = this.calRange
    const calendars = checkToday ? this.data.calendars.map(c => ({ ...c, manual: true })) : this.data.calendars
    const checks = this.data.calendars.filter(c => c.connection_key).map(c => ({ slug: c.source, key: c.connection_key, status: "ok" as const, checked_at: clock() }))
    this.emit({ type: "calendar", id, from, to, checks, calendars, events: this.data.events.filter((e) => e.end >= from && e.start <= to), ...(checkToday && { incomplete: [] }), deleted }, delay)
  }
  private pendingBoot: Outbound[] = []
  mode: MockMode = "live"
  private mailScene = ""
  private scanScene = ""
  private scan?: ScanFrame
  private travelProfileAsked = false
  private paused = false
  private used = 0
  failWrites = false
  private failTaskRead = false
  private failMemorySearch = false
  private tvRun = 0
  private usage: PlanUsage | null = planUsage(45)

  subscribe(listener: (message: Inbound) => void) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private emit(message: Inbound, delay = 140) {
    const timer = setTimeout(() => {
      this.timers.delete(timer)
      this.listeners.forEach((listener) => listener(message))
    }, delay)
    this.timers.add(timer)
  }

  private tvConnected(run: number, id: string, tv: Tv, delay: number) {
    this.later(() => {
      if (run !== this.tvRun) return
      this.emit({ type: "tv.pairing", id, host: tv.host, state: "connected", brand: tv.brand }, 0)
      this.data.settings = { ...this.data.settings, tv: { on: true, tv, revision: `paired-${run}` } }
      this.emit({ type: "settings", settings: this.data.settings }, 0)
    }, delay)
  }

  private devices: Device[] = homeDevices()
  private failDeviceList = new URLSearchParams(globalThis.location?.search).get("devices") === "error"
  private states: Record<string, DeviceState> = homeStates()
  /** First run skipped email: no mail app, so Home leads with Connect your email; connecting Gmail takes it away. */
  emailSkipped() {
    const d = this.data
    d.apps = d.apps.filter((a) => a.slug !== "gmail" && a.slug !== "outlook")
    d.feed = d.feed.filter((f) => f.app !== "gmail")
    const mail = d.confirms.filter((c) => /^(mail|gmail|outlook)$/i.test(c.app ?? ""))
    for (const confirm of mail) this.emit({ type: "confirm.cleared", id: confirm.id, outcome: "no" }, 0)
    d.confirms = d.confirms.filter((c) => !mail.includes(c))
    d.settings = { ...d.settings, connect_email: true }
    this.emit({ type: "settings", settings: d.settings }, 0)
    this.emit({ type: "apps", apps: d.apps }, 0)
    this.emit({ type: "feed", items: this.feedItems() }, 0)
  }

  /** break-ui: the longest names, a device still setting up, one asleep for weeks, a Roku-style TV (steps, mute toggle) paused on a long title. */
  worstDevices() {
    const now = clock()
    this.devices = [
      { id: "mac", kind: "mac", name: "Aleksandra Wiśniewska-Kowalczyk's MacBook Pro (16-inch, 2025)", online: true, this: true, linked_at: now - 400 * 86_400_000 },
      { id: "pc", kind: "windows", name: "DESKTOP-7F3K2QH", online: true, linked_at: now - 86_400_000 },
      { id: "jo", kind: "ios", name: "Jo", online: true, linked_at: now - 3 * 86_400_000 },
      { id: "jp", kind: "ios", name: "アレクサンドラのiPhone 17 Pro Max", online: false, seen_at: now - 23 * 86_400_000, linked_at: now - 90 * 86_400_000 },
      { id: "new", name: "New device", linked_at: now - 30_000 },
      { id: "studio", kind: "mac", name: "Studio", online: false, linked_at: now - 9 * 86_400_000 },
    ]
    this.states = { ...this.states, tv: { device_id: "tv", playing: { app: "Prime Video", title: "The Lord of the Rings: The Rings of Power — Season 2, Episode 8: “Shadow and Flame” (Extended Director's Cut)", paused: true }, volume: { muted: true }, power: true, can: { playback: true, volume: "steps", mute: "toggle", power: true } } }
    this.data.settings = { ...this.data.settings, tv: { on: true, revision: "worst", tv: { name: "Living Room TV (Fire TV Stick 4K Max, 2nd gen)", host: "192.168.1.40" } } }
    this.emit({ type: "settings", settings: this.data.settings }, 0)
    this.emit({ type: "device.state", states: Object.values(this.states) }, 0)
    this.emit({ type: "devices", devices: this.devices }, 0)
    this.manyRuns()
  }
  /** Gmail's connection expires: it signs out, its items leave Needs you, and Home shows the one card at the top. */
  signOut(slug = "gmail") {
    this.data.apps = this.data.apps.map((a) => (a.slug === slug ? { ...a, status: "needs_auth", error: "Sign-in expired", stopped_at: clock(), account: undefined, lost: [{ account: a.account, stopped_at: clock() }] } : a))
    this.data.feed = this.data.feed.filter((f) => f.app !== slug)
    this.emit({ type: "apps", apps: this.data.apps }, 0)
    this.emit({ type: "feed", items: this.feedItems() }, 0)
  }

  /** Nothing is waiting on him: Home says which apps it checked instead of sitting empty. */
  quietDay() {
    for (const confirm of this.data.confirms) this.emit({ type: "confirm.cleared", id: confirm.id, outcome: "no" }, 0)
    this.data.feed = []
    this.data.confirms = []
    this.emit({ type: "feed", items: [] }, 0)
  }

  private retries = 0

  /** The Mac's reconnect loop while Remy's servers are out of reach: 10 s, then 20 s, then every 30 s. */
  private retryLoop(delay = 10_000, loop = ++this.retries) {
    if (this.mode !== "offline" || loop !== this.retries) return
    this.emit({ type: "connection", state: "connecting", retry_at: Date.now() + delay }, 0)
    this.later(() => this.retryLoop(Math.min(delay * 2, 30_000), loop), delay)
  }

  /** The brain's devices push when a device connects or drops: flips the PC. */
  togglePC() {
    this.devices = this.devices.map((x) => (x.id !== "pc" ? x : x.online ? { ...x, online: false, seen_at: clock() } : { ...x, online: true, seen_at: undefined }))
    this.emit({ type: "devices", devices: this.devices }, 0)
  }

  private later(fn: () => void, delay: number) {
    const timer = setTimeout(() => {
      this.timers.delete(timer)
      fn()
    }, delay)
    this.timers.add(timer)
  }

  /** A running scan reads in steps, then lands with the offers it found. */
  private playScan() {
    const scan = this.scan
    if (!scan || scan.state !== "running") return
    const found = this.data.suggestions.length ? this.data.suggestions : seed(clock()).suggestions.filter((s) => s.kind !== "brief").slice(0, 3)
    ;[[38, 0], [96, 1], [131, 2]].forEach(([read, hits], i) => this.later(() => {
      if (this.scan?.scan !== scan.scan) return
      this.scan = { ...this.scan, read, found: hits, ...(hits && !this.scan.first_offer_at ? { first_offer_at: clock() } : {}) }
      this.emit({ type: "scan", ...this.scan }, 0)
    }, 1_400 * (i + 1)))
    this.later(() => {
      if (this.scan?.scan !== scan.scan) return
      this.scan = { ...this.scan, state: "done", read: 148, found: found.length }
      this.data.suggestions = found
      this.emit({ type: "suggestions", suggestions: found, used: found.length }, 0)
      this.emit({ type: "scan", ...this.scan }, 0)
    }, 5_600)
  }

  setMode(mode: MockMode, mailScene = "", scanScene = "") {
    this.timers.forEach(clearTimeout)
    this.timers.clear()
    this.mode = mode
    this.mailScene = mailScene
    this.travelProfileAsked = false
    this.data = seed(clock(), mode)
    this.failTaskRead = this.failMemorySearch = mode === "lists"
    if (import.meta.env.MODE === "day-strip") {
      dayScene(this.data, clock())
      this.drafted = new Set(this.data.feed.filter(item => item.draft).map(item => item.id))
    }
    if (mode === "lists") {
      this.data.feed = this.data.feed.filter((f) => f.id !== "promise:sam-deck")
      this.data.tasks = this.data.tasks.filter((t) => !t.done).map((t) => ({ ...t, due: undefined, due_all_day: undefined }))
      this.data.facts.push({ id: "checkout-note", kind: "note", source: "saved", at: clock(), text: "Checkout retries: preserve the existing order ID." })
      this.data.turns.push({ id: "checkout-turn", who: "you", conversation: "checkout", at: clock(), text: "Check the checkout retries before release." })
    }
    this.calendarDelete = undefined
    this.devices = homeDevices()
    this.states = homeStates()
    if (mode === "empty") {
      this.devices = this.devices.filter((x) => x.this)
      this.states = { mac: { ...this.states.mac, playing: undefined } }
      this.data.settings = { ...this.data.settings, tv: { on: false }, login: "approval", apps: this.data.settings.apps.map((a) => ({ ...a, granted: a.app === "Microphone" || a.app === "Accessibility" })) }
      this.data = { ...this.data, facts: [], older: [], turns: [], agenda: [], activity: [], runs: [], confirms: [], suggestions: [], quick: [], apps: [], feed: [], calendars: this.data.calendars.filter((c) => c.source === "remy"), events: [], lists: this.data.lists.filter((l) => l.source === "remy").map((l) => ({ ...l, default: true })), tasks: [] }
    }
    if (mode === "worst") this.data = worstCase(this.data, clock())
    this.checkedMail = false
    if (mode === "connections") {
      const gmail = { slug: "gmail", name: "Gmail", status: "connected" as const, accounts: [
        { account: "Personal", status: "connected" as const, key: "a".repeat(64) },
        { account: "Work", status: "connected" as const, key: "b".repeat(64) },
      ] }
      const discord = { slug: "discord", name: "Discord", status: "needs_auth" as const, accounts: [
        { account: "Studio", status: "needs_auth" as const, key: "c".repeat(64), stopped_at: stoppedAt(clock()) },
      ] }
      this.data = { ...this.data, apps: [gmail, discord], turns: [], runs: [], confirms: [], feed: [], suggestions: [],
        calendars: this.data.calendars.filter(c => c.source === "mac"), events: [] }
    }
    if (mailScene) {
      this.data = { ...this.data, turns: [], older: [], runs: [], confirms: [],
        settings: mailScene === "inbox" ? { ...this.data.settings, epoch: "demo-inbox", account_key: "demo-inbox" } : this.data.settings,
        feed: mailScene === "inbox" ? [{ id: "gmail:review-trip", kind: "reply", app: "gmail", at: clock(), title: "Flight itinerary",
          snippet: "Check the departure details in your itinerary.", from: { name: "Trip desk" }, reply_expected: null }] : [],
        suggestions: mockMailOffers(mailScene, clock()) }
    }
    this.scanScene = scanScene
    this.scan = undefined
    if (scanScene) {
      const at = clock()
      const found = scanScene === "partial" ? 2 : scanScene === "found" ? 3 : 0
      const state = scanScene === "found" || scanScene === "nothing" ? "done" : scanScene === "running" ? "running" : scanScene
      this.scan = { scan: "scan-preview", source: "gmail", state: state as ScanFrame["state"], read: scanScene === "running" ? 0 : scanScene === "failed" ? 0 : scanScene === "partial" ? 61 : 148, found, window_days: 14, started_at: at - 4_000, connected_at: at - 5_000, deadline_at: at + 56_000, ...(scanScene === "partial" || scanScene === "failed" ? { retry: true as const } : {}) }
      const offers = this.data.suggestions.filter((s) => s.kind !== "brief")
      this.data.suggestions = scanScene === "running" ? [] : offers.slice(0, found)
    }
    this.usage = mode === "empty" ? null : planUsage(45)
    this.learning = true
    this.hidden.clear()
  }

  /** The brain's once-a-month notice at 80%. A home without a plan never gets one. */
  planNotice() {
    if (!this.usage) return
    this.usage = planUsage(80, this.usage.month)
    this.emitUsage("usage.notice")
  }

  /** The month's budget is used up: tasks pause until the plan renews. */
  planUsedUp() {
    if (!this.usage) return
    this.usage = planUsage(100, this.usage.month)
    this.emitUsage("usage.paused")
  }

  private emitUsage(type: "usage.notice" | "usage.paused") {
    const usage = this.usage!
    const [year, month] = usage.month.split("-").map(Number)
    this.emit({ type, usage, resets_at: Date.UTC(year, month, 1) }, 200)
  }

  private async locate() {
    if (this.gallery) return
    let place = this.data.place
    if (import.meta.env.MODE === "day-strip") {
      this.emit({ type: "place", ...place }, 0)
      if (this.mode !== "offline") this.emit({ type: "weather", ...sampleWeather(clock()) }, 0)
      return
    }
    try {
      const res = await fetch("./geo")
      if (res.ok) {
        const geo = (await res.json()) as Partial<Place>
        if (geo.city && typeof geo.lat === "number") place = { ...place, ...geo, source: "ip" }
      }
    } catch {}
    this.emit({ type: "place", ...place }, 0)
    if (this.mode === "offline") return
    const near = Math.abs(place.lat - this.data.place.lat) < 0.3 && Math.abs(place.lon - this.data.place.lon) < 0.3
    const weather = await (near ? this.prefetched : brainWeather(place).catch(() => null))
    if (weather) this.emit({ type: "weather", ...weather, place: { city: place.city, source: place.source } }, 0)
  }

  async send(message: Outbound) {
    if (this.mode === "loading") {
      this.pendingBoot.push(message)
      return
    }
    const writes = ["device.control", "reminder.complete", "feed.act", "apps.connect", "apps.disconnect", "history.delete", "request", "memory.update", "memory.forget", "memory.learning", "confirm.answer", "stop", "undo", "permission.request", "suggestion.act", "voice.start", "feed.send", "place.set", "quick.pin", "quick.remove", "pause", "suggestions.settings", "calendar.create", "calendar.update", "calendar.delete", "feed.unmute", "tasks.create", "tasks.update", "tasks.complete", "tv.settings", "tv.forget", "feedback.send", "settings.set", "update.check", "logs.export", "account.sign_out", "remy.remove"]
    if ((message.type === "apps.remove" || writes.includes(message.type)) && (this.failWrites || this.mode === "offline")) {
      const text = this.mode === "offline" ? "Can't reach Remy's servers. It retries on its own; try again once it's back." : "Couldn't do that: Remy's servers didn't answer in time. Try again in a minute."
      return this.emit({ type: "error", id: message.id, error: text }, 420)
    }
    const d = this.data
    switch (message.type) {
      case "reconnect":
        if (this.mode !== "offline") return this.emit({ type: "connection", state: "online" }, 220)
        this.retries++
        this.emit({ type: "connection", state: "connecting", retry_at: Date.now() }, 0)
        return this.later(() => this.retryLoop(1_000), 700)
      case "hello":
        if (this.mode === "offline") {
          this.later(() => this.retryLoop(), 300)
          this.emit({ type: "settings", settings: d.settings }, 0)
          this.emit({ type: "agenda", items: d.agenda }, 0)
          this.emit({ type: "activity", items: d.activity }, 0)
          this.locate()
          return
        }
        this.emit({ type: "connection", state: "online" }, 220)
        this.emit({ type: "features", types: ["memory.remember", "feed.detail", "feed.find", "calendar.find", "mail.teach", "event.rsvp", "suggestion.feedback", "run.review", "usage.get", "devices.link", "task.help", "task.errand", ...(this.scanScene ? ["scan.connect"] : [])] }, 0)
        this.locate()
        this.later(() => this.emit({ type: "settings", settings: d.settings }, 0), 60)
        this.emit({ type: "agenda", items: d.agenda }, 90)
        this.emit({ type: "activity", items: d.activity }, 90)
        this.emit({ type: "quick", items: d.quick }, 120)
        this.emit({ type: "paused", paused: this.paused }, 60)
        d.runs.forEach((run) => this.emit({ type: "run", ...run }, 260))
        this.playScan()
        d.confirms.forEach((confirm) => {
          this.later(() => { if (d.confirms.includes(confirm)) this.emit({ type: "confirm", ...confirm }, 0) }, 280)
          this.later(() => this.clearConfirm(confirm.id, "expired"), confirm.expires_at - clock())
        })
        if (d.runs.some((r) => r.id === "run-desk")) this.tickDesk(0)
        return
      case "history.get":
        if (this.mode === "offline") return this.emit({ type: "error", id: message.id, error: "History is unavailable while Remy is offline." }, 500)
        if (!message.before) return this.emit({ type: "history", id: message.id, turns: d.turns, more: d.older.length > 0 }, 380)
        return this.emit({ type: "history", id: message.id, turns: d.older, more: false }, 650)
      case "devices.list":
        if (this.failDeviceList) {
          this.failDeviceList = false
          return this.emit({ type: "error", id: message.id, error: "unavailable" }, 200)
        }
        if (this.mode === "offline") return this.emit({ type: "error", id: message.id, error: "Remy can't reach its home to check your devices." }, 400)
        return this.emit({ type: "devices", id: message.id, devices: this.devices }, 200)
      case "device.control": {
        const cur = this.states[message.device_id] ?? { device_id: message.device_id }
        const a = message.action
        const next: DeviceState = { ...cur, volume: cur.volume && { ...cur.volume } }
        const max = cur.volume?.max ?? 100
        if ((a === "play" || a === "pause") && cur.playing) next.playing = { ...cur.playing, paused: a === "pause" }
        if ((a === "next" || a === "previous") && cur.playing) next.playing = { ...cur.playing, title: tracks[(tracks.indexOf(cur.playing.title) + (a === "next" ? 1 : tracks.length - 1)) % tracks.length] ?? cur.playing.title, paused: false }
        if (next.volume && a === "volume") next.volume = { ...next.volume, level: Math.max(0, Math.min(max, message.level ?? 0)), muted: false }
        if (next.volume && (a === "volume_up" || a === "volume_down")) next.volume = { ...next.volume, level: Math.max(0, Math.min(max, (cur.volume?.level ?? 0) + (a === "volume_up" ? 1 : -1))), muted: false }
        if (next.volume && (a === "mute" || a === "unmute" || a === "mute_toggle")) next.volume = { ...next.volume, muted: a === "mute_toggle" ? !cur.volume?.muted : a === "mute" }
        if (a === "power") next.power = !(cur.power ?? true)
        this.states = { ...this.states, [message.device_id]: next }
        this.emit({ type: "ok", id: message.id }, 140)
        return this.emit({ type: "device.state", states: [next] }, 140)
      }
      case "devices.link":
        if (this.mode === "offline") return this.emit({ type: "devices.link", id: message.id, error: "unavailable" }, 300)
        this.emit({ type: "devices.link", id: message.id, code: "K7Q2XP", url: "https://brain.remy.example/link/K7Q2XP", app_url: "remy://link?code=K7Q2XP", expires_at: clock() + 10 * MIN }, 320)
        if (!this.devices.some((d) => d.kind === "ios")) {
          this.later(() => {
            this.devices = [...this.devices, { id: "phone", kind: "ios", name: "Karanvir's iPhone", online: true, linked_at: clock() }]
            this.emit({ type: "devices", devices: this.devices }, 0)
          }, 6000)
        }
        return
      case "device.remove":
        this.devices = this.devices.filter((d) => d.id !== message.device)
        return this.emit({ type: "devices", id: message.id, devices: this.devices }, 220)
      case "apps.list":
        if (this.mode === "offline") return this.emit({ type: "error", id: message.id, error: "Connected apps are unavailable while Remy is offline." }, 400)
        return this.later(() => this.emit({ type: "apps", id: message.id, apps: d.apps }, 0), 300)
      case "apps.catalog": {
        const { apps: all, names } = await loadCatalog()
        const q = message.query?.toLowerCase() ?? ""
        const status = new Map(d.apps.map((a) => [a.slug, a.status]))
        const pool = all.filter((a) => (!message.ready || a.a !== "unavailable") && (!q || a.n.toLowerCase().includes(q) || a.s.includes(q)))
        const counts = new Map<string, number>()
        pool.forEach((a) => a.c.forEach((c) => counts.set(c, (counts.get(c) ?? 0) + 1)))
        const rank = (a: Raw) => (status.has(a.s) ? 0 : 2) + (q && a.n.toLowerCase().startsWith(q) ? 0 : 1)
        const list = pool.filter((a) => !message.category || a.c.includes(message.category)).map((a, i) => ({ a, i })).sort((x, y) => rank(x.a) - rank(y.a) || x.i - y.i).map(({ a }) => a)
        const start = Number(message.cursor ?? 0)
        const limit = Math.min(message.limit ?? 60, 200)
        const page = list.slice(start, start + limit).map((a) => ({ slug: a.s, name: a.n, logo: a.l ?? `https://logos.composio.dev/api/${a.s}`, description: a.d, categories: a.c, auth: a.a, status: status.get(a.s) }))
        const categories = message.cursor ? undefined : [...counts].sort((x, y) => y[1] - x[1]).map(([id, count]) => ({ id, name: (names[id] ?? id).replace(/\b(crm|ai|hr|seo|sms)\b/g, (w) => w.toUpperCase()).replace(/^./, (c) => c.toUpperCase()), count })).filter((c) => c.id !== "model-context-protocol")
        return this.emit({ type: "apps.catalog", id: message.id, apps: page, total: list.length, next: start + limit < list.length ? String(start + limit) : undefined, categories }, start ? 260 : 380)
      }
      case "scan.status":
        return this.emit(this.scan ? { type: "scan", id: message.id, ...this.scan } : { type: "ok", id: message.id }, 160)
      case "scan.retry": {
        if (!this.scan?.retry || this.scan.scan !== message.scan) return this.emit({ type: "error", id: message.id, error: "That scan is no longer available. Reconnect the app to try again." }, 200)
        const at = clock()
        this.scan = { ...this.scan, scan: `scan-preview-${at}`, state: "running", read: 0, found: 0, started_at: at, deadline_at: at + 60_000, retry: undefined }
        this.emit({ type: "scan", id: message.id, ...this.scan }, 200)
        return this.playScan()
      }
      case "suggestions.get":
        if (this.mode === "offline") return
        this.used = d.suggestions.filter((s) => s.kind !== "brief").length
        return this.emit({ type: "suggestions", id: message.id, suggestions: d.suggestions, used: this.used }, 900)
      case "suggestion.act": {
        const s = d.suggestions.find((x) => x.id === message.suggestion)
        if (message.action === "accept" && s?.mail_actions) {
          const offered = s.mail_actions.find(({ kind }) => kind === message.mail_action)
          if (!offered) return this.emit({ type: "error", id: message.id, error: "That action isn’t offered." })
          if (offered.kind === "travel_profile" && this.travelProfileAsked) {
            return this.emit({ type: "suggestions", id: message.id, suggestions: d.suggestions, used: this.used }, 160)
          }
          if (offered.kind === "travel_profile") this.travelProfileAsked = true
          const at = clock()
          this.emit({ type: "turn", turn: { id: message.id, conversation: "c-live", at, who: "you", via: "typed", text: offered.label } }, 60)
          if (offered.kind === "calendar" || offered.kind === "reminder" || offered.kind === "check_in_reminder") {
            const text = offered.kind === "check_in_reminder" ? "Done. I’ll remind you when online check-in opens Dec 10 at 9:10 am Pacific."
              : offered.kind === "reminder" ? "Done. I added a reminder for the internet bill, due Dec 17."
              : s.id === "mail-preview-invite" ? "Added the winter studio open house to your calendar, Dec 12, 5–7 pm."
              : "Added both flights to your calendar: Dec 11 outbound and Dec 14 return."
            this.emit({ type: "turn", turn: { id: `${message.id}:remy`, conversation: "c-live", at: at + 420, who: "remy", text } }, 420)
            const left = s.mail_actions.filter(({ kind }) => kind !== offered.kind)
            d.suggestions = left.length ? d.suggestions.map((x) => x.id === s.id ? { ...x, mail_actions: left } : x) : d.suggestions.filter((x) => x.id !== s.id)
          } else {
            const text = {
              rsvp: "Would you like to accept, decline, or say maybe to the winter studio open house?",
              tracking: "Parcel reference: EXAMPLE-814. Expected arrival: Dec 4 by 8 pm.",
              availability: "You have 30 minutes free Monday at 2 pm or Thursday at 10:30 am Pacific.",
              draft_reply: "Draft preview: Hi Avery, does Thursday at 10:30 am Pacific work for a 30-minute cover review?",
              travel_profile: "Which country issued the passport you’ll travel on? Just the country.",
            }[offered.kind]
            this.emit({ type: "turn", turn: { id: `${message.id}:remy`, conversation: "c-live", at: at + 420, who: "remy", text } }, 420)
          }
          return this.emit({ type: "suggestions", id: message.id, suggestions: d.suggestions, used: this.used }, 160)
        }
        d.suggestions = d.suggestions.filter((x) => x.id !== message.suggestion)
        if (s && message.action === "accept" && s.offer) this.answer(message.id, s.offer.request, "typed")
        if (s?.rule && message.action === "never") d.proactive = { ...d.proactive, muted: [...d.proactive.muted, s.rule] }
        return this.emit({ type: "suggestions", id: message.id, suggestions: d.suggestions, used: this.used }, 160)
      }
      case "task.errand": {
        const checked = clock() - 2 * MIN_
        const dmv = (path: string) => ({ url: "https://www.dmv.ca.gov/portal/vehicle-registration/" + path, site: "dmv.ca.gov", checked_at: checked })
        if (message.task.id === "t5") return this.emit({ type: "errand", id: message.id, task: "t5", checked_at: checked, next: { kind: "fill_form", label: "Fill in the renewal form", url: "https://www.dmv.ca.gov/portal/vehicle-registration/vehicle-registration-renewal/" }, options: [], facts: [
          { label: "Fee", text: "Set by your car's value and county; your renewal notice shows the exact amount", source: dmv("registration-fees/") },
          { label: "What you need", text: "Plate number, last 5 digits of the VIN, insurance, and a smog check on file if due", source: dmv("vehicle-registration-renewal/") },
          { label: "Deadline", text: "No grace period: 1 to 10 days late adds $20 plus 10% of the vehicle license fee", source: dmv("registration-fees/penalties/") },
          { label: "Where", text: "Online at dmv.ca.gov, or pay cash at a DMV kiosk", source: dmv("vehicle-registration-renewal/") },
        ] }, 1400)
        if (message.task.id === "t12") return this.emit({ type: "errand", id: message.id, task: "t12", checked_at: checked, next: { kind: "save_note", label: "Save these to a note" }, facts: [], options: [
          { name: "IKEA MITTZON, 47¼ × 23⅝ in", price: "$499.99", why: "Electric, with dual motors", source: { url: "https://www.ikea.com/us/en/p/mittzon-desk-sit-stand-electric-white-s19526130/", site: "ikea.com", checked_at: checked } },
          { name: "IKEA RELATERA, 46⅛ × 23⅝ in", price: "$169.99", why: "Cheapest; you raise it with a crank", source: { url: "https://www.ikea.com/us/en/p/relatera-desk-sit-stand-white-s99552865/", site: "ikea.com", checked_at: checked } },
        ] }, 1400)
        return this.emit({ type: "errand", id: message.id, task: message.task.id, facts: [], options: [], checked_at: clock() }, 600)
      }
      case "task.help": {
        const step = message.step === true
        this.emit({ type: "ok", id: message.id }, 40)
        const now = clock()
        this.emit({ type: "turn", turn: { id: message.id, conversation: "c-live", at: now, who: "you", via: "typed", text: !step ? "Help me with this task." : message.task.id === "t12" ? "Save what you looked up for this task to a new note." : "Fill in this task's form on its official page, then stop there. Don't submit, pay, sign or send anything." } }, 60)
        this.emit({ type: "voice", state: "thinking" }, 80)
        const text = message.task.id === "t5"
          ? step ? "Opening the renewal on dmv.ca.gov now. I'll fill in your plate and VIN, then stop at payment for you." : "Your car registration expired yesterday, and California has no grace period. Want me to fill in the renewal form on dmv.ca.gov? Paying stays with you."
          : message.task.id === "t12" && step ? "Saving both desks to a note now: the electric IKEA MITTZON at $499.99 and the hand-crank IKEA RELATERA at $169.99." : "What would help most with it?"
        this.emit({ type: "turn", turn: { id: message.id + ":remy", conversation: "c-live", at: now + 1500, who: "remy", text } }, 1500)
        return this.emit({ type: "voice", state: "standby" }, 1520)
      }
      case "catchup.get": {
        const day = (offset: number, h: number, m = 0) => { const t = new Date(clock()); return new Date(t.getFullYear(), t.getMonth(), t.getDate() + offset, h, m).getTime() }
        const sam = { name: "Sam Lee", handle: "@sam" }
        const priya = { name: "Priya Raman", handle: "@priya" }
        const next = (weekday: number) => ((weekday - new Date(clock()).getDay() + 7) % 7) || 7
        const wed = next(3)
        const thu = next(4)
        const review = { id: "googlecalendar:launch-review", calendar: "google:karan@hey.com", title: "Launch review", start: day(1, 10), end: day(1, 11), attendees: [{ name: "Karan Kang", you: true, organizer: true, status: "yes" as const }, { ...sam, status: "yes" as const }] }
        return this.emit({ type: "catchup", id: message.id, suggestion: message.suggestion, summary: "2 deadlines, today and Wed. 1 meeting to move", rows: [
          { item: "slack:D02:1801", who: "Sam Lee", ask: "Pricing page copy for legal", due_at: day(wed, 0), due_all_day: true, message: { from: sam, at: clock() - 80 * MIN_, app: "slack", where: "DM", text: "Did the pricing page copy land? Legal wants a look by Wednesday.", url: "https://slack.com" } },
          { item: "slack:C08:1802", who: "Sam Lee", ask: "Move the launch review", move: { event: review, slots: [day(thu, 10, 30), day(thu, 14)] }, message: { from: sam, at: clock() - 50 * MIN_, app: "slack", where: "#remy-launch", text: "Can we move the launch review to Thursday?", url: "https://slack.com" } },
          { item: "slack:C08:1732", who: "Priya Raman", ask: "Notes on the onboarding copy", due_at: day(0, 16), message: { from: priya, at: clock() - 38 * MIN_, app: "slack", where: "#remy-launch", text: "Can you look at the onboarding copy before 4? I left comments on the second screen, mostly the permissions step.", url: "https://slack.com" } },
        ] }, 1100)
      }
      case "suggestion.feedback": {
        if (message.less === null) {
          const s = this.parked.get(message.suggestion)
          if (s) d.suggestions = [s, ...d.suggestions]
        } else {
          const s = d.suggestions.find((x) => x.id === message.suggestion)
          if (s) this.parked.set(s.id, s)
          d.suggestions = d.suggestions.filter((x) => x.id !== message.suggestion)
        }
        return this.emit({ type: "suggestions", id: message.id, suggestions: d.suggestions, used: this.used }, 140)
      }
      case "run.review": {
        const run = d.runs.find((r) => r.id === message.run)
        const undone = message.keep ? [] : (run?.changes ?? []).flatMap((c) => c.activity && (message.activity === undefined || c.activity === message.activity) ? [c.activity] : [])
        d.activity = d.activity.map((a) => undone.includes(a.id) ? { ...a, undone: true } : a)
        if (!message.keep && !undone.length) return this.emit({ type: "error", id: message.id, error: "Remy can't undo that yet." }, 160)
        this.updateRun(message.run, { changes: message.activity === undefined ? [] : (run?.changes ?? []).filter((c) => c.activity !== message.activity) })
        this.emit({ type: "activity", items: d.activity }, 200)
        if (message.receipt && !message.keep) return this.emit({ type: "run.reviewed", id: message.id, run: message.run, undone, remaining: [], retryable: false }, 160)
        return this.emit({ type: "ok", id: message.id }, 160)
      }
      case "event.rsvp": {
        d.events = d.events.map((e) => (e.id === message.event ? { ...e, attendees: e.attendees?.map((p) => (p.you ? { ...p, status: message.answer } : p)) } : e))
        this.emit({ type: "calendar", from: 0, to: 8.64e15, calendars: d.calendars, events: d.events }, 200)
        return this.emit({ type: "ok", id: message.id }, 200)
      }
      case "wake.settings": {
        d.settings = { ...d.settings, wake: { on: message.on } }
        this.emit({ type: "settings", settings: d.settings }, 120)
        return this.emit({ type: "ok", id: message.id }, 120)
      }
      case "eyes.settings": {
        d.settings = { ...d.settings, eyes: { calibrated: false, ...d.settings.eyes, on: message.on, camera: "allowed" } }
        this.emit({ type: "settings", settings: d.settings }, 120)
        if (message.on && !d.settings.eyes?.calibrated) setTimeout(() => this.send({ type: "eyes.calibrate", id: "mock-calibrate" }), 400)
        return this.emit({ type: "ok", id: message.id }, 120)
      }
      case "eyes.calibrate": {
        d.settings = { ...d.settings, eyes: { on: true, camera: "allowed", ...d.settings.eyes, calibrated: true } }
        this.emit({ type: "settings", settings: d.settings }, 1600)
        return this.emit({ type: "ok", id: message.id }, 1600)
      }
      case "tv.settings":
        d.settings = { ...d.settings, tv: { ...d.settings.tv, on: message.on } }
        this.emit({ type: "settings", settings: d.settings }, 120)
        return this.emit({ type: "ok", id: message.id }, 120)
      case "tv.forget":
        if (message.revision !== d.settings.tv?.revision) return this.emit({ type: "error", id: message.id, error: "The paired TV changed. Check it before trying again." }, 160)
        d.settings = { ...d.settings, tv: { on: d.settings.tv?.on ?? false } }
        this.emit({ type: "settings", settings: d.settings }, 160)
        return this.emit({ type: "ok", id: message.id }, 160)
      case "tv.scan": {
        const run = ++this.tvRun
        const tvs = mockTvs.slice(0, Number(new URLSearchParams(globalThis.location?.search).get("tvs") ?? mockTvs.length))
        const found = (n: number, done: boolean, delay: number) => this.later(() => {
          if (run !== this.tvRun) return
          this.emit({ type: "tv.found", id: message.id, tvs: tvs.slice(0, n), done }, 0)
          if (done && tvs.length === 1) void this.send({ type: "tv.pair", host: tvs[0].host, id: message.id })
        }, delay)
        tvs.forEach((_, i) => found(i + 1, false, 300 * (i + 1)))
        return found(tvs.length, true, 1500)
      }
      case "tv.pair": {
        const { host } = message
        const run = ++this.tvRun
        const tv = mockTvs.find((t) => t.host === host)
        const step = (state: TvPairState, delay: number, extra?: { message?: string; length?: number }) => this.later(() => run === this.tvRun && this.emit({ type: "tv.pairing", id: message.id, host, state, brand: tv?.brand, ...extra }, 0), delay)
        step("connecting", 60)
        if (!tv) return step("failed", 1400, { message: `Nothing answers at ${host}.` })
        if (tv.brand === "google_tv") return step("needs_code", 1000, { length: 6 })
        const allowAt = tv.brand === "roku" ? 0 : host === "192.168.1.154" ? 1300 + 6000 : 1100
        if (host === "192.168.1.154") step("needs_debugging", 1300)
        if (allowAt) step("waiting_for_allow", allowAt)
        return this.tvConnected(run, message.id, tv, allowAt ? allowAt + 3000 : 900)
      }
      case "tv.code": {
        const run = ++this.tvRun
        const tv = mockTvs.find((t) => t.host === message.host)
        if (!tv) return
        if (message.code.length !== 6) return this.later(() => run === this.tvRun && this.emit({ type: "tv.pairing", id: message.id, host: tv.host, state: "needs_code", brand: tv.brand, length: 6, message: "That code didn't work." }, 0), 700)
        return this.tvConnected(run, message.id, tv, 1200)
      }
      case "tv.cancel":
        this.tvRun++
        return
      case "suggestions.settings": {
        const { kinds, unmute, mute, on, brief_at } = message
        const off = new Set([unmute ?? []].flat())
        const muted = [...d.proactive.muted.filter((m) => !off.has(m.id)), ...[mute ?? []].flat().filter((id) => !d.proactive.muted.some((m) => m.id === id)).map((id) => ({ id, label: id }))]
        d.proactive = { ...d.proactive, on: on ?? d.proactive.on, brief_at: brief_at ?? d.proactive.brief_at, kinds: { ...d.proactive.kinds, ...kinds }, muted }
        return this.emit({ type: "suggestions.settings", id: message.id, ...d.proactive }, 140)
      }
      case "quick.pin":
        d.quick = d.quick.map((q) => (q.text === message.text ? { ...q, pinned: message.pinned } : q))
        return this.emit({ type: "quick", items: d.quick }, 120)
      case "quick.remove":
        d.quick = d.quick.filter((q) => q.text !== message.text)
        return this.emit({ type: "quick", items: d.quick }, 120)
      case "pause":
        this.paused = message.on
        return this.emit({ type: "paused", paused: message.on }, 120)
      case "place.set":
        if (import.meta.env.MODE === "day-strip") return this.emit({ type: "error", id: message.id, error: "Sample location only" }, 0)
        d.place = message.place
        brainWeather(message.place).then((w) => this.emit({ type: "weather", ...w }, 0)).catch(() => {})
        return this.emit({ type: "place", ...message.place }, 160)
      case "feed.draft":
        message.items.forEach((i) => this.drafted.add(i))
        return this.emit({ type: "feed", id: message.id, items: this.feedItems() }, 2200)
      case "feed.mutes":
        return this.emit({ type: "feed.mutes", id: message.id, senders: this.muted, taught: this.taughtSenders() }, 160)
      case "feed.unmute":
        if (message.taught) this.taught = this.taught.filter((one) => !(one.box === message.taught && one.id === message.sender))
        else this.muted = this.muted.filter((m) => !(m.app === message.app && m.id === message.sender))
        this.emit({ type: "feed.mutes", id: message.id, senders: this.muted, taught: this.taughtSenders() }, 120)
        return this.emit({ type: "feed", id: message.id, items: this.feedItems() }, 160)
      case "tasks.get":
        if (this.failTaskRead) {
          this.failTaskRead = false
          return this.emit({ type: "error", id: message.id, error: "Couldn't load tasks." }, 420)
        }
        return this.emit({ type: "tasks", id: message.id, lists: d.lists, tasks: d.tasks }, 420)
      case "tasks.create": {
        if (message.dedupe) return this.cardTask(message.id, message.task)
        const task: Task = { ...message.task, id: `task-${clock()}` }
        d.tasks = [...d.tasks, task]
        const list = d.lists.find((l) => l.id === task.list)
        this.addActivity({ id: `a-${task.id}`, at: clock(), app: list?.source === "mac" ? "Reminders" : "Remy", text: `Added “${task.title}” to ${list?.name ?? "your tasks"}`, undoable: false, verified: true })
        return this.emit({ type: "tasks", id: message.id, lists: d.lists, tasks: d.tasks }, 260)
      }
      case "tasks.update":
        d.tasks = d.tasks.map((t) => {
          const { id, due, due_all_day } = message.task
          return t.id !== id || due === undefined ? t : { ...t, due: due ?? undefined, due_all_day: due === null ? undefined : due_all_day }
        })
        return this.emit({ type: "tasks", id: message.id, lists: d.lists, tasks: d.tasks }, 200)
      case "tasks.complete":
        d.tasks = d.tasks.map((t) => (t.id === message.task ? { ...t, done: message.done } : t))
        return this.emit({ type: "tasks", id: message.id, lists: d.lists, tasks: d.tasks }, 200)
      case "calendar.get":
        if (message.year) {
          const { from, to } = message, inside = d.events.filter((e) => e.end > from && e.start < to)
          const marks = Object.fromEntries(d.calendars.map((c) => [c.id, inside.filter((e) => e.calendar === c.id).map((e): Mark => [e.start, e.end, e.all_day ? 1 : 0])]))
          return this.emit({ type: "calendar", id: message.id, from, to, calendars: d.calendars, events: [], marks, incomplete: [] }, 320)
        }
        this.calRange = { from: message.from, to: message.to }
        return this.emitCalendar(message.id, 320, message.check_today)
      case "calendar.show":
        d.calendars = d.calendars.map((c) => (c.id === message.calendar ? { ...c, shown: message.shown } : c))
        return this.emitCalendar(message.id, 80)
      case "calendar.create": {
        if (message.dedupe) return this.cardEvent(message.id, message.event, message.recheck)
        const event: CalEvent = { ...message.event, id: `${message.event.calendar.startsWith("mac:") ? "mac:" : ""}ev-${clock()}` }
        d.events = [...d.events, event]
        this.addActivity({ id: `a-${event.id}`, at: clock(), app: d.calendars.find((c) => c.id === event.calendar)?.source === "mac" ? "Calendar" : "Remy", text: `Added “${event.title}” to your calendar`, undoable: false, verified: true })
        return this.emitCalendar(message.id)
      }
      case "calendar.update":
        if (!d.calendars.find((c) => c.id === message.event.calendar)?.writable) return this.emit({ type: "error", id: message.id, error: "That calendar is read-only." }, 200)
        d.events = d.events.map((e) => {
          const { id, place, link, notes, ...event } = message.event
          if (e.id !== id) return e
          const mac = e.calendar.startsWith("mac:")
          return { ...e, ...event, place: mac && place === undefined ? e.place : place || undefined, link: mac && link === undefined ? e.link : link || undefined, notes: mac && notes === undefined ? e.notes : notes || undefined }
        })
        return this.emitCalendar(message.id)
      case "calendar.delete": {
        const target = message.event
        const event = d.events.find((e) => typeof target === "string"
          ? e.id === target
          : e.id === target.id && e.calendar === target.calendar)
        if (!event) return this.emit({ type: "error", id: message.id, error: "That event is gone." }, 200)
        const calendar = d.calendars.find((c) => c.id === event.calendar)
        if (!calendar?.writable) return this.emit({ type: "error", id: message.id, error: "That calendar is read-only." }, 200)
        if ((typeof target === "string") !== (calendar.source === "mac")) {
          return this.emit({ type: "error", id: message.id, error: "That event isn't on that calendar." }, 200)
        }
        if (typeof target === "string") {
          d.events = d.events.filter((e) => e.id !== target || e.calendar !== event.calendar)
          this.emit({ type: "ok", id: message.id }, 120)
          return this.emitCalendar()
        } else if (message.seen) {
          d.events = d.events.filter((e) => e !== event)
          return this.emitCalendar(message.id, 260, false, true)
        } else {
          if (this.calendarDelete) this.clearConfirm(this.calendarDelete.confirm, "expired")
          const app = calendar.source === "googlecalendar" ? "Google Calendar" : calendar.source === "outlook" ? "Outlook" : "Remy"
          const start = new Date(event.start).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" })
          const confirm: Confirm = { id: `delete-event-${message.id}`, app, kind: "delete", prompt: `${app}: delete “${event.title}” on ${start}?`, expires_at: clock() + 300_000 }
          this.calendarDelete = { confirm: confirm.id, event: { id: event.id, calendar: event.calendar } }
          d.confirms = [...d.confirms, confirm]
          this.emit({ type: "confirm", ...confirm }, 120)
          this.later(() => this.clearConfirm(confirm.id, "expired"), 300_000)
        }
        return this.emitCalendar(message.id)
      }
      case "feed.send": {
        const sent: string[] = []
        const failed: { item: string; error: string }[] = []
        message.replies.forEach((r) => {
          const item = d.feed.find((f) => f.id === r.item)
          if (!item || this.hidden.has(r.item) || !r.text.trim()) {
            failed.push({ item: r.item, error: "That reply couldn't be sent." })
            return
          }
          this.hidden.add(r.item)
          sent.push(r.item)
          this.addActivity({ id: `a-${r.item}`, at: clock(), app: item.app === "slack" ? "Slack" : "Gmail", text: `Replied to ${item.from?.name ?? "them"}: “${r.text}”`, undoable: false, afterYes: true, verified: true, proof: { label: "View sent", url: item.url ?? item.app } })
        })
        return this.emit({ type: "feed", id: message.id, items: this.feedItems(), sent, failed }, 600)
      }
      case "apps.connect": {
        const known = (await loadCatalog()).apps.find((a) => a.s === message.slug)
        if (known?.a === "unavailable") return this.emit({ type: "apps.connect", id: message.id, error: "no_managed_auth", name: known.n }, 400)
        const key = crypto.randomUUID().replaceAll("-", "").repeat(2)
        this.emit({ type: "apps.connect", id: message.id, url: `https://example.test/sign-in/${message.slug}`, connection_key: key }, 350)
        this.later(() => {
          const app = { slug: message.slug, name: known?.n ?? message.slug, logo: `https://logos.composio.dev/api/${message.slug}`, status: "connected" as const, accounts: [{ key, account: "Studio", status: "connected" as const }] }
          d.apps = [...d.apps.filter((a) => a.slug !== message.slug), app]
          if (app.slug === "googlecalendar") {
            d.calendars.push({ id: key, connection_key: key, name: "Studio", source: app.slug, color: "#507EEC", writable: true, shown: true })
            d.events.push({ calendar: key, id: "review", title: "Studio review", start: clock() + 30 * MIN, end: clock() + 60 * MIN })
          }
          this.emit({ type: "apps", apps: d.apps }, 0)
          if (message.slug === "gmail" && !d.feed.length) {
            d.feed = seed(clock()).feed.filter((f) => f.app === "gmail").map(f => ({ ...f, connection_key: key }))
            this.emit({ type: "feed", items: d.feed }, 600)
          }
        }, 2200)
        return
      }
      case "apps.remove": {
        const { slug, key } = message
        d.apps = d.apps.flatMap(a => {
          if (a.slug !== slug || !a.accounts) return [a]
          const accounts = a.accounts.filter(account => account.key !== key)
          return accounts.length ? [{ ...a, accounts }] : []
        })
        d.feed = d.feed.filter(f => f.connection_key !== key)
        d.calendars = d.calendars.filter(c => c.connection_key !== key)
        d.events = d.events.filter(e => e.calendar !== key)
        return this.emit({ type: "apps", id: message.id, apps: d.apps, removed: { slug, key } }, 400)
      }
      case "feed.get":
        if (this.mode === "offline") return this.emit({ type: "error", id: message.id, error: "Can't check your apps while Remy is offline." }, 400)
        if (this.mode === "connections") {
          const checks = d.apps.flatMap(a => a.accounts?.filter(account => account.status === "connected" && a.slug === "gmail").map(({ key, account }) => ({
            slug: a.slug, key, checked_at: clock(), last_success: clock() - HOUR, status: !this.checkedMail && account === "Work" ? "partial" as const : "ok" as const,
          })) ?? [])
          this.checkedMail = true
          return this.emit({ type: "feed", id: message.id, items: d.feed, checks, partial: checks.filter(c => c.status === "partial").map(c => c.slug) }, 500)
        }
        return this.later(() => this.emit({ type: "feed", id: message.id, items: this.feedItems(), ...(this.mode === "live" && !this.mailScene ? { mail: this.mailRows() } : {}), updates: mockMailUpdates(this.mailScene), partial: this.mode === "live" && !this.mailScene ? d.apps.filter((a) => a.status === "connected" && !d.feed.some((f) => f.app === a.slug)).slice(0, 1).map((a) => a.slug) : undefined }, 0), 700)
      case "feed.find": {
        const words = message.query.toLowerCase().split(/\s+/)
        const items = [...mockRecentMail(clock()), mockOldMail(clock())].filter((row) => words.every((word) => [row.title, row.from?.name, row.snippet].some((part) => part?.toLowerCase().includes(word))))
        return this.emit({ type: "feed.found", id: message.id, items }, 600)
      }
      case "calendar.find": {
        const calendar = d.calendars.find((c) => c.source === "googlecalendar")
        const [key] = active(d.apps.find((a) => a.slug === "googlecalendar"))
        const words = message.query.toLowerCase().split(/\s+/)
        const events = !calendar || key === undefined ? [] : [...d.events.filter((e) => e.calendar === calendar.id), ...farEvents(clock(), calendar.id)]
          .filter((e) => words.every((word) => [e.title, e.place, ...(e.attendees ?? []).filter((p) => !p.you).map((p) => p.name)].join("\n").toLowerCase().includes(word)))
          .map((e) => ({ ...e, calendar_name: calendar.name, color: calendar.color, connection_key: key }))
        return this.emit({ type: "calendar.found", id: message.id, events }, 600)
      }
      case "feed.act": {
        const item = d.feed.find((f) => f.id === message.item)
        if (message.action === "done" || message.action === "snooze") this.hidden.add(message.item)
        if (item?.from && message.action === "mute") this.muted.push({ app: item.app, id: item.from.id ?? item.from.name, name: item.from.name })
        if (message.action === "teach") {
          const listed = item ?? this.mailRows().find((row) => row.id === message.item)
          const before = this.taughtSenders()
          const said = this.taught.find((one) => one.item === message.item)
          const needs = message.needs === null ? said?.was : message.needs
          this.taught = this.taught.filter((one) => one.item !== message.item)
          if (listed && typeof needs === "boolean") this.taught.push({ item: listed.id, was: message.needs === null ? undefined : said?.needs, box: listed.id.split(":", 2).join(":"), app: listed.app, id: listed.from?.id ?? listed.from?.name ?? "", name: listed.from?.name ?? "", needs })
          const taught = message.needs === null ? undefined : this.taughtSenders().find((one) => !before.some(({ id, needs }) => id === one.id && needs === one.needs))
          return this.emit({ type: "feed", id: message.id, items: this.feedItems(), ...(this.mode === "live" && !this.mailScene ? { mail: this.mailRows() } : {}), ...(taught ? { taught } : {}) }, 220)
        }
        if (item && message.action === "reply") {
          const draft = item.app === "slack" ? "Looking now, I'll have notes on the permissions step before 4." : item.id === "gmail:18f2a" ? "3 pm Friday works. See you in the big room." : "Thanks Dana, I'll sign it this weekend."
          const confirm: Confirm = { id: `c-${item.id}`, prompt: `Reply to ${item.from?.name ?? "them"}: “${draft}”`, app: item.app === "slack" ? "Slack" : "Gmail", kind: "send", expires_at: clock() + 5 * MIN }
          d.confirms.push(confirm)
          this.emit({ type: "confirm", ...confirm }, 1100)
        }
        if (item && message.action === "rsvp" && message.shown) {
          this.hidden.add(item.id)
          this.addActivity({ id: `a-${item.id}`, at: clock(), app: "googlecalendar", text: `Accepted "${item.title}"`, undoable: false, verified: true })
          return this.emit({ type: "feed", id: message.id, accepted: item.id }, 220)
        } else if (item && message.action === "rsvp") {
          const confirm: Confirm = { id: `c-${item.id}`, prompt: `Tell ${item.from?.name ?? "them"} you'll attend “Quarterly planning”?`, app: "Google Calendar", kind: "send", expires_at: clock() + 5 * MIN }
          d.confirms.push(confirm)
          this.emit({ type: "confirm", ...confirm }, 500)
        }
        return this.emit({ type: "feed", id: message.id, items: this.feedItems() }, 220)
      }
      case "history.delete": {
        const ids = [...d.turns, ...d.older].filter((t) => (message.turns ?? []).includes(t.id) || t.conversation === message.conversation).map((t) => t.id)
        d.turns = d.turns.filter((t) => !ids.includes(t.id))
        d.older = d.older.filter((t) => !ids.includes(t.id))
        return this.emit({ type: "history.deleted", id: message.id, turns: ids }, 200)
      }
      case "memory.list":
        if (this.mode === "offline") return this.emit({ type: "error", id: message.id, error: "Memory is unavailable while Remy is offline." }, 500)
        {
          const q = message.query?.trim().toLowerCase()
          if (q && this.failMemorySearch) {
            this.failMemorySearch = false
            return this.emit({ type: "error", id: message.id, error: "Couldn't search memory." }, 180)
          }
          return this.emit({ type: "memory", id: message.id, facts: q ? d.facts.filter((f) => f.text.toLowerCase().includes(q)) : d.facts, learning: this.learning }, q ? 180 : 420)
        }
      case "memory.remember": {
        if (this.mode === "offline") return this.emit({ type: "error", id: message.id, error: "Memory is offline." })
        const remembered = `fact-${Date.now()}`
        d.facts = [{ id: remembered, source: "saved", fromNote: true, kind: "note", text: message.text, at: clock() }, ...d.facts.filter(f => f.text !== message.text)]
        return this.emit({ type: "memory", id: message.id, facts: d.facts, learning: this.learning, remembered }, 260)
      }
      case "memory.update":
        d.facts = d.facts.map((f) => (f.id === message.fact ? { ...f, text: message.text, at: clock() } : f))
        return this.emit({ type: "memory", id: message.id, facts: d.facts, learning: this.learning }, 260)
      case "memory.forget": {
        const ids = message.ids ?? []
        const about = message.about?.toLowerCase()
        const kept = ids === "all" ? [] : d.facts.filter((f) => !ids.includes(f.id) && !(about && f.text.toLowerCase().includes(about)))
        const forgotten = d.facts.length - kept.length
        d.facts = kept
        if (ids === "all") {
          const turns = [...d.older, ...d.turns].map((t) => t.id)
          d.turns = []
          d.older = []
          this.emit({ type: "history.deleted", turns }, 220)
        }
        return this.emit({ type: "memory", id: message.id, facts: d.facts, learning: this.learning, forgotten }, 260)
      }
      case "memory.learning":
        this.learning = message.on
        return this.emit({ type: "memory", id: message.id, facts: d.facts, learning: this.learning }, 200)
      case "confirm.answer": {
        const confirm = d.confirms.find((c) => c.id === message.id)
        const event = this.calendarDelete?.confirm === message.id ? this.calendarDelete.event : undefined
        if (event && (!confirm || confirm.expires_at <= clock())) return this.clearConfirm(message.id, "expired")
        this.clearConfirm(message.id, message.yes ? "yes" : "no")
        if (message.id.startsWith("mail-preview-")) return
        if (message.id.startsWith("cleanup-")) return this.cleanupAnswered(message.id, message.yes)
        if (event) {
          if (message.yes) {
            d.events = d.events.filter((e) => e.id !== event.id || e.calendar !== event.calendar)
            this.emitCalendar()
          }
          return
        }
        if (confirm && message.yes && confirm.id.startsWith("c-") && confirm.id.includes(":")) {
          const item = confirm.id.slice(2)
          this.hidden.add(item)
          this.emit({ type: "feed", items: this.feedItems() }, 300)
          this.addActivity({ id: `a-${message.id}`, at: clock(), app: confirm.app ?? "Remy", text: confirm.prompt.replace(/^Reply to /, "Replied to ").replace(/:.*$/, ""), undoable: false, afterYes: true })
          return
        }
        if (confirm && message.yes) {
          this.addActivity({ id: `a-${message.id}`, at: clock(), app: confirm.app ?? "Remy", text: "Sent the reply to Alex Chen", undoable: false, afterYes: true })
          this.emit({ type: "turn", turn: { id: "r-alex:remy", conversation: "c-live", at: clock(), who: "remy", text: "Sent. Alex has your reply.", actions: [{ tool: "mail.send", app: "Mail", summary: "Sent to Alex Chen" }] } }, 900)
        }
        return
      }
      case "stop": {
        const ids = message.run ? [message.run] : d.runs.filter((r) => r.state === "running" || r.state === "waiting").map((r) => r.id)
        ids.forEach((id) => this.updateRun(id, { state: "stopped", step: "Stopped" }))
        if (ids.includes("run-alex")) this.clearConfirm("c-alex", "no")
        return this.emit({ type: "ok", id: message.id }, 120)
      }
      case "activity.undo": {
        const undone = message.activities.filter((a) => this.cardMade.has(a))
        for (const a of undone) {
          const made = this.cardMade.get(a)!
          d.events = d.events.filter((e) => e.id !== made)
          d.tasks = d.tasks.filter((t) => t.id !== made)
          this.cardMade.delete(a)
        }
        this.emit({ type: "undone", id: message.id, undone, failed: message.activities.filter((a) => !undone.includes(a)) }, 260)
        this.emitCalendar()
        return this.emit({ type: "tasks", lists: d.lists, tasks: d.tasks }, 0)
      }
      case "undo": {
        const asked = message.activities ?? (message.activity ? [message.activity] : [])
        const undone = asked.filter((a) => a.startsWith("a-mac:") && this.cardMade.has(a))
        for (const a of undone) {
          const made = this.cardMade.get(a)!
          d.events = d.events.filter((e) => e.id !== made)
          d.tasks = d.tasks.filter((t) => t.id !== made)
          this.cardMade.delete(a)
        }
        if (undone.length) {
          this.emitCalendar(undefined, 0)
          this.emit({ type: "tasks", lists: d.lists, tasks: d.tasks }, 0)
        }
        if (message.activities) return this.emit({ type: "undone", id: message.id, undone, failed: asked.filter((a) => !undone.includes(a)) }, 260)
        return this.emit(undone.length ? { type: "ok", id: message.id } : { type: "error", id: message.id, error: "Remy can't undo that yet." }, 280)
      }
      case "reminder.complete":
        d.agenda = d.agenda.filter((a) => a.id !== message.reminder)
        this.emit({ type: "agenda", items: d.agenda }, 200)
        return this.addActivity({ id: `a-${message.reminder}-${clock()}`, at: clock(), app: "Reminders", text: "Completed a reminder", undoable: false })
      case "permission.request":
        d.settings = { ...d.settings, apps: d.settings.apps.map((a) => (a.app === message.app ? { ...a, granted: true } : a)) }
        return this.emit({ type: "settings", settings: d.settings }, 1100)
      case "voice.start":
        return this.heyRemy()
      case "voice.stop":
        return this.emit({ type: "voice", state: "standby" }, 0)
      case "feedback.send":
        return this.emit({ type: "ok", id: message.id }, 600)
      case "settings.set":
        if (message.key.startsWith("alerts_") && d.settings.alerts) {
          const field = ({ alerts_notify: "notify", alerts_speak: "speak", alerts_quiet_nights: "quiet_nights" } as const)[message.key as "alerts_notify" | "alerts_speak" | "alerts_quiet_nights"]
          d.settings = { ...d.settings, alerts: { ...d.settings.alerts, [field]: message.on, ...(field === "notify" && message.on ? { permission: "on" } : {}) } }
        } else d.settings = { ...d.settings, [message.key]: message.key === "login" ? (message.on ? "on" : "off") : message.on }
        return this.emit({ type: "settings", settings: d.settings }, 120)
      case "update.check":
      case "logs.export":
      case "account.sign_out":
      case "remy.remove":
        return this.emit({ type: "ok", id: message.id }, 700)
      case "usage.get":
        return this.emit({ type: "usage", id: message.id, usage: this.usage }, 180)
      case "request":
        if (message.receipt && message.via === "typed") this.emit({ type: "ok", id: message.id }, 100)
        return this.answer(message.id, message.text, "typed")
      case "travel.get": {
        const minutes = Object.entries(drives).find(([name]) => message.place.includes(name))?.[1]
        if (this.mode === "offline") return this.emit({ type: "travel", id: message.id, event: message.event, unavailable: "location" }, 300)
        if (minutes === undefined) return this.emit({ type: "travel", id: message.id, event: message.event, unavailable: "place" }, 300)
        return this.emit({ type: "travel", id: message.id, event: message.event, minutes, mode: "drive", leave_by: Math.floor((message.start - minutes * MIN) / (5 * MIN)) * 5 * MIN }, 300)
      }
      case "open":
        return this.emit({ type: "ok", id: message.id }, 50)
      case "window.close":
        return
    }
  }

  flushLoading() {
    this.mode = "live"
    const queued = this.pendingBoot
    this.pendingBoot = []
    queued.forEach((message) => this.send(message))
  }

  private clearConfirm(id: string, outcome: "yes" | "no" | "expired") {
    if (this.calendarDelete?.confirm === id) this.calendarDelete = undefined
    if (!this.data.confirms.some((c) => c.id === id)) return
    this.data.confirms = this.data.confirms.filter((c) => c.id !== id)
    this.emit({ type: "confirm.cleared", id, outcome }, 120)
    if (id === "c-alex") this.updateRun("run-alex", outcome === "yes" ? { state: "done", step: "Sent" } : { state: "stopped", step: outcome === "expired" ? "Expired" : "Not sent" })
  }

  private updateRun(id: string, patch: Partial<Run>) {
    const run = this.data.runs.find((r) => r.id === id)
    if (!run) return
    Object.assign(run, patch)
    this.emit({ type: "run", ...run }, 140)
  }

  private addActivity(item: ActivityItem) {
    this.data.activity = [item, ...this.data.activity]
    this.emit({ type: "activity", items: this.data.activity }, 300)
  }

  private tickDesk(step: number) {
    this.later(() => {
      const run = this.data.runs.find((r) => r.id === "run-desk")
      if (!run || run.state !== "running") return
      if (step + 1 >= deskSteps.length) return
      this.updateRun("run-desk", { step: deskSteps[step + 1], progress: Math.min(0.95, (run.progress ?? 0) + 0.18), stage: { n: step + 2, of: deskSteps.length }, frame: frames[Math.min(step + 1, frames.length - 1)] })
      this.tickDesk(step + 1)
    }, 7000)
  }

  finishRun() {
    const run = this.data.runs.find((r) => r.id === "run-desk")
    if (!run || run.state !== "running") return
    const activity = `a-desk-${clock()}`
    this.updateRun("run-desk", { state: "done", step: "Saved to Notes", progress: 1, stage: { n: deskSteps.length, of: deskSteps.length }, changes: [{ app: "Notes", text: "Created “Standing desks under $600” with 3 picks", activity }, { app: "Safari", text: "Opened 4 tabs: Wirecutter, Uplift, Fully, Flexispot" }] })
    this.addActivity({ id: activity, at: clock(), app: "Notes", text: "Saved “Standing desks under $600” with 3 picks", undoable: false })
    this.emit({ type: "turn", turn: { id: "r-305:remy:done", conversation: "c-live", at: clock(), who: "remy", text: "Your note is ready: the electric IKEA MITTZON ($499.99) and the hand-crank IKEA RELATERA ($169.99), with each one's page on ikea.com.", actions: [{ tool: "notes.create", app: "Notes", summary: "Created “Standing desks under $600”" }] } }, 500)
  }

  /** The Gmail cleanup a Home offer starts: the full scan's steps on a run card, then one plan with its biggest senders. */
  private cleanup(id: string) {
    const run: Run = { id: `run-cleanup-${id}`, title: "Clean up my Gmail inbox", label: "Inbox", slot: 3, app: "Gmail", device: "Remy", step: "Scanning your full Gmail inbox", state: "running", progress: 0.05, started_at: clock() }
    this.data.runs = [run, ...this.data.runs]
    this.emit({ type: "run", ...run }, 200)
    const steps: [number, string, number][] = [
      [1200, "Scanning your full inbox: 7,500 of 15,900", 0.3],
      [2600, "Found 13,820 promotions, social, updates and forum emails; checking which to keep", 0.6],
      [4200, "Found 12,935 emails to clear in 15,900; naming the biggest senders", 0.85],
    ]
    steps.forEach(([ms, step, progress]) => this.later(() => this.updateRun(run.id, { step, progress }), ms))
    this.later(() => {
      this.updateRun(run.id, { state: "waiting", step: "Waiting for your yes", progress: 0.9 })
      const confirm: Confirm = {
        id: `cleanup-${id}`, app: "Gmail", kind: "other", expires_at: clock() + 5 * MIN,
        prompt: "Your inbox has 15,900 emails, 14,764 unread. Of those, 9,395 are promotions, 2,112 are social notifications, 1,273 are updates older than a month and 155 are forum emails. The biggest senders are Facebook (1,152), Hulu (969) and Chase (778). Mail from real people (41), starred and important mail (585) and the rest of Primary stay put. Archive those 12,935 and mark them read?",
        breakdown: [{ label: "Facebook", count: 1152 }, { label: "Hulu", count: 969 }, { label: "Chase", count: 778 }, { label: "DoorDash", count: 702 }, { label: "LinkedIn", count: 655 }],
      }
      this.data.confirms.push(confirm)
      this.emit({ type: "confirm", ...confirm }, 100)
      this.emit({ type: "turn", turn: { id: `${id}:remy`, conversation: "c-live", at: clock(), who: "remy", text: confirm.prompt } }, 100)
      this.emit({ type: "voice", state: "standby" }, 120)
    }, 5200)
  }

  /** His yes archives the plan's emails, with an Undo on the run card and in Activity; a no leaves everything. */
  private cleanupAnswered(confirm: string, yes: boolean) {
    const run = `run-${confirm}`
    if (!yes) return this.updateRun(run, { state: "stopped", step: "Nothing archived" })
    const activity = `a-${confirm}`
    const text = "Archived and marked read 12,935 emails"
    this.updateRun(run, { state: "done", step: "Archived 12,935 emails", progress: 1, changes: [{ app: "gmail", text, activity }] })
    this.addActivity({ id: activity, at: clock(), app: "gmail", text, undoable: true, run, afterYes: true })
  }

  /** Four more runs at once, so Working on shows six with their cursor colours. */
  /** The preview's "Meeting soon": the design review moves to 9 minutes from now. */
  meetingSoon() {
    this.data.events = this.data.events.map((e) => (e.id === "design-review" ? { ...e, start: clock() + 9 * MIN, end: clock() + 54 * MIN } : e))
    this.emitCalendar(undefined, 80)
  }

  manyRuns() {
    const more = ([
      { id: "run-flights", title: "Find flights to Austin for Lena's wedding", label: "Flights", slot: 2, app: "Safari", device: "MacBook Pro", step: "Comparing United and Southwest", state: "running", started_at: clock() - 3 * MIN },
      { id: "run-tidy", title: "Tidy the Downloads folder", label: "Tidy", slot: 3, app: "Finder", device: "MacBook Pro", step: "Sorting 212 files by type", state: "running", started_at: clock() - 2 * MIN },
      { id: "run-photos", title: "Pick 20 photos from the cabin trip", label: "Photos", slot: 4, app: "Photos", device: "MacBook Pro", step: "Skipping blurry and duplicate shots", state: "running", started_at: clock() - MIN },
      { id: "run-notes", title: "Turn the design review notes into tasks", label: "Notes", slot: 5, app: "Notes", device: "MacBook Pro", step: "Reading the meeting notes", state: "running", started_at: clock() },
    ] as Run[]).filter((r) => !this.data.runs.some((x) => x.id === r.id))
    this.data.runs.push(...more)
    more.forEach((run, i) => this.emit({ type: "run", ...run }, 120 * (i + 1)))
  }

  newConfirm() {
    const confirm: Confirm = { id: `c-${clock()}`, prompt: "Delete 14 promotional emails from Gap and Old Navy?", app: "Mail", kind: "delete", expires_at: clock() + 5 * MIN }
    this.data.confirms.push(confirm)
    this.emit({ type: "confirm", ...confirm }, 100)
  }

  heyRemy() {
    if (this.mode === "offline") return
    const phrase = "Remind me to call Mom at six"
    const words = phrase.split(" ")
    const start = clock()
    this.emit({ type: "voice", state: "listening", level: 0.2, partial: "" }, 0)
    for (let i = 1; i <= 26; i++) {
      const partial = words.slice(0, Math.min(words.length, Math.floor(i / 3.2))).join(" ")
      this.emit({ type: "voice", state: "listening", level: 0.25 + Math.abs(Math.sin(i * 1.7)) * 0.65, partial }, i * 95)
    }
    this.emit({ type: "voice", state: "listening", level: 0.1, partial: phrase }, 2600)
    const id = `r-${start.toString(36)}`
    this.later(() => this.answer(id, phrase, "voice"), 2900)
  }

  private answer(id: string, text: string, via: "voice" | "typed") {
    const now = clock()
    this.emit({ type: "turn", turn: { id, conversation: "c-live", at: now, who: "you", via, text } }, 60)
    this.emit({ type: "voice", state: "thinking" }, 80)
    const lower = text.toLowerCase()
    let reply: Turn = { id: `${id}:remy`, conversation: "c-live", at: now + 1500, who: "remy", text: `I looked into “${text}”. Nothing on your Mac needs to change, so here's the short answer: you're clear until the design review in a few minutes.` }
    if (/clean up my gmail/.test(lower)) return this.cleanup(id)
    if (lower.includes("remind")) {
      reply = { ...reply, text: "Done. I'll remind you to call Mom at 6:00 PM.", actions: [{ tool: "reminders.add", app: "Reminders", summary: "Added “Call Mom” for 6:00 PM" }] }
      this.later(() => this.addActivity({ id: `a-${id}`, at: clock(), app: "Reminders", text: "Added “Call Mom” for 6:00 PM", undoable: false }), 1500)
    } else if (lower.includes("play") || lower.includes("music")) {
      reply = { ...reply, text: "Playing Focus on Spotify.", actions: [{ tool: "spotify.play", app: "Spotify", summary: "Played Focus" }] }
    } else if (lower.includes("brief me")) {
      reply = { ...reply, text: "Design review in a few minutes, lunch with Jordan, then dinner with Maya at Nopa. Priya needs the onboarding copy reviewed before 4, and rain starts mid-afternoon." }
    } else if (lower.includes("attention in my inbox")) {
      reply = { ...reply, text: this.mailScene
        ? this.data.suggestions.slice(0, 3).map((s) => s.detail ?? s.title).join("\n") || "Nothing needs your attention."
        : "Alex is waiting to hear if 3 pm Friday works. Dana needs the lease renewal signed by Monday." }
    } else if (lower.includes("draft replies")) {
      reply = { ...reply, text: "Drafting replies now. Each one waits for your yes under Needs you." }
    } else if (lower.includes("tidy")) {
      reply = { ...reply, text: "Done. Safari is on the left, Notes on the right, and everything else is minimized.", actions: [{ tool: "window.tile", app: "Safari", summary: "Tidied 6 windows" }] }
    } else if (lower.includes("plan tomorrow")) {
      reply = { ...reply, text: "Tomorrow: standup at 9:30, quarterly planning at 11, lunch with Jordan at 1. I'd block 2 to 4 for the Home window. Want me to?" }
    } else if (lower.includes("prep me")) {
      reply = { ...reply, text: "The design review covers the Home window. Alex replied about Friday, and Priya left comments on onboarding. I put the agenda in Notes." }
    } else if (lower.includes("weather")) {
      reply = { ...reply, text: "62° and clear in San Francisco, dropping to 51° tonight. No umbrella needed for dinner." }
    }
    this.emit({ type: "turn", turn: reply }, 1500)
    this.emit({ type: "voice", state: via === "voice" ? "speaking" : "standby" }, 1520)
    if (via === "voice") this.emit({ type: "voice", state: "standby" }, 3600)
  }
}

type Raw = { s: string; n: string; l?: string; c: string[]; d: string; a: "managed" | "none" | "unavailable"; k: number }
let catalogData: Promise<{ apps: Raw[]; names: Record<string, string> }> | undefined
const loadCatalog = () => (catalogData ??= import("@/data/catalog.json").then((m) => m.default as unknown as { apps: Raw[]; names: Record<string, string> }))
