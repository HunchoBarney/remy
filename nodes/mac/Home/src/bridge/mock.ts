import { clock, daypart } from "../lib/clock"
import type { Task, TaskList, ActivityItem, AgendaItem, Bridge, CalEvent, CalendarSource, Confirm, ConnectedApp, Fact, FeedItem, Inbound, Outbound, Place, ProactiveSettings, QuickAction, Run, Settings, Suggestion, Turn } from "./types"

export type MockMode = "live" | "empty" | "loading" | "offline"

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

function seed(now: number) {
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
    { id: "r-301:remy", at: now - 228 * MIN, who: "remy", text: "Done. It's at 3:30 PM now and Priya has the update.", actions: [{ tool: "calendar.move", app: "Calendar", summary: "Moved 1:1 with Priya to 3:30 PM" }] },
    { id: "r-302", at: now - 200 * MIN, who: "you", via: "voice", text: "Play my focus playlist" },
    { id: "r-302:remy", at: now - 200 * MIN + 3000, who: "remy", text: "Playing Focus on Spotify.", actions: [{ tool: "spotify.play", app: "Spotify", summary: "Played Focus" }] },
    { id: "r-303", at: now - 96 * MIN, who: "you", via: "voice", text: "Tell Maya I'm running ten minutes late" },
    { id: "r-303:remy", at: now - 95 * MIN, who: "remy", text: "Sent after your yes: “Running 10 late, sorry!”", actions: [{ tool: "messages.send", app: "Messages", summary: "Sent to Maya" }] },
    { id: "r-304", at: now - 38 * MIN, who: "you", via: "typed", text: "put safari and notes side by side" },
    { id: "r-304:remy", at: now - 38 * MIN + 2000, who: "remy", text: "Safari is on the left, Notes on the right.", actions: [{ tool: "window.tile", app: "Safari", summary: "Tiled Safari and Notes" }] },
    { id: "r-305", at: now - 6 * MIN, who: "you", via: "voice", text: "Compare standing desks under 600 dollars and put the best three in a note" },
    { id: "r-305:remy", at: now - 6 * MIN + 3000, who: "remy", text: "On it. I'm reading reviews in Safari now and will drop the top three in Notes." },
  ])

  const evening = daypart(now) === "evening"
  const agenda: AgendaItem[] = evening ? [
    { id: "e3", at: now + 48 * MIN, end: now + 140 * MIN, title: "Dinner with Maya", kind: "event", place: "Nopa" },
    { id: "r2", at: now + 160 * MIN, title: "Call Mom", kind: "reminder" },
    { id: "r3", at: now + 120 * MIN, title: "Put the bins out", kind: "reminder" },
    { id: "e4", at: at(9, 30, 1), end: at(9, 45, 1), title: "Standup", kind: "event", place: "Zoom", link: "zoom.us/j/1201" },
    { id: "e5", at: at(11, 0, 1), end: at(12, 0, 1), title: "Quarterly planning", kind: "event", place: "Office · Room 4B" },
    { id: "e6", at: at(13, 0, 1), end: at(14, 0, 1), title: "Lunch with Jordan", kind: "event", place: "Souvla, Hayes St" },
  ] : [
    { id: "e1", at: now + 9 * MIN, end: now + 54 * MIN, title: "Remy design review", kind: "event", place: "Zoom", link: "zoom.us/j/8812" },
    { id: "e2", at: now + 95 * MIN, end: now + 125 * MIN, title: "Lunch with Jordan", kind: "event", place: "Souvla, Hayes St" },
    { id: "r1", at: now + 150 * MIN, title: "Pick up dry cleaning", kind: "reminder" },
    { id: "e3", at: now + 230 * MIN, end: now + 320 * MIN, title: "Dinner with Maya", kind: "event", place: "Nopa" },
    { id: "r2", at: now + 290 * MIN, title: "Call Mom", kind: "reminder" },
    { id: "e4", at: at(9, 30, 1), end: at(9, 45, 1), title: "Standup", kind: "event", place: "Zoom", link: "zoom.us/j/1201" },
    { id: "e5", at: at(11, 0, 1), end: at(12, 0, 1), title: "Quarterly planning", kind: "event", place: "Office · Room 4B" },
  ]

  const activity: ActivityItem[] = [
    { id: "a6", at: now - 38 * MIN, app: "Safari", text: "Put Safari and Notes side by side", undoable: true, verified: true },
    { id: "a5", at: now - 95 * MIN, app: "Messages", text: "Sent “Running 10 late, sorry!” to Maya", undoable: false, afterYes: true, verified: true, proof: { label: "View in Messages", url: "messages://maya" } },
    { id: "a4", at: now - 130 * MIN, app: "Remy", text: "Remembered you prefer window seats", undoable: true, verified: true, proof: { label: "Edit", url: "remy://memory" } },
    { id: "a3", at: now - 170 * MIN, app: "Reminders", text: "Added “Renew passport photos” for Saturday", undoable: true, verified: false },
    { id: "a2", at: now - 200 * MIN, app: "Spotify", text: "Played Focus", undoable: false, verified: true },
    { id: "a1", at: now - 228 * MIN, app: "Calendar", text: "Moved 1:1 with Priya to 3:30 PM", undoable: true, verified: true, proof: { label: "Open event", url: "https://calendar.google.com" } },
  ]

  const runs: Run[] = [
    { id: "run-desk", title: "Compare standing desks under $600", app: "Safari", device: "MacBook Pro", step: "Reading Wirecutter's pick", state: "running", progress: 0.42, started_at: now - 6 * MIN },
    { id: "run-nopa", title: "Book a table for two at Nopa, 7 pm", app: "Safari", device: "MacBook Pro", step: "Signing in to OpenTable", state: "running", started_at: now - 4 * MIN, stuck: "Stuck on the OpenTable sign-in page for 2 min" },
  ]

  const confirms: Confirm[] = [
    { id: "c-alex", prompt: "Send Alex Chen: “Friday works. 3 pm at the office?”", app: "Mail", kind: "send", expires_at: now + 4 * MIN + 12_000 },
  ]

  const morning = daypart(now) === "morning"
  const time = (ms: number) => new Date(ms).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })
  const suggestions: Suggestion[] = [
    ...(morning ? [{ id: "brief", kind: "brief" as const, title: "Your morning, in 4 things", detail: "Design review 9:30 · Alex is waiting · REM-212 due tonight", why: "Your brief at 8:00, from Calendar, Gmail, Slack and Linear", at: at(8, 0), items: [
      { app: "googlecalendar", title: "Design review at 9:30, then lunch with Jordan at 1", why: "4 meetings today, the first in 9 min" },
      { app: "gmail", title: "Alex is waiting on a time for Friday", why: "Asked 3 h ago", url: "https://mail.google.com" },
      { app: "slack", title: "Priya wants onboarding notes before 4", why: "Mentioned you in #remy-launch", url: "https://slack.com" },
      { app: "linear", title: "REM-212 is due tonight", why: "In progress · High", url: "https://linear.app", due_at: now + 6 * HOUR },
    ], rule: { id: "brief", label: "the morning brief" } }] : []),
    evening
      ? { id: "s-leave", kind: "nudge", title: `Leave by ${time(now + 25 * MIN)} for Nopa`, detail: "Dinner with Maya at 7 · 18 min drive", why: "Dinner at Nopa is at 7:00 and traffic is light, so 18 minutes", at: now, expires_at: now + 25 * MIN, offer: { label: "Directions", request: "Open directions to Nopa in Maps" }, rule: { id: "calendar.leave", label: "leave-by times" } }
      : { id: "s-join", kind: "nudge", title: "Design review in 9 min", detail: "Zoom · with Priya, Sam and 3 others", why: "It's on your calendar and the Zoom link is in the invite", at: now, expires_at: now + 9 * MIN, offer: { label: "Join", request: "Join the Remy design review on Zoom" }, rule: { id: "calendar.join", label: "meeting reminders" } },
    { id: "s-deck", kind: "follow_up", title: "Send Sam the Q4 deck", detail: "You said you would today", why: "You told Sam in Slack at 10:12 you'd send it today, and it hasn't gone out", at: now - 40 * MIN, offer: { label: "Draft it", request: "Draft a message to Sam with the Q4 deck attached" }, rule: { id: "followup.promises", label: "follow-ups you promised" } },
    { id: "s-replies", kind: "offer", title: "Draft replies to Priya and Alex", detail: "Both asked you something today", why: "Both asked you a question today and you usually answer within a day", at: now - 10 * MIN, offer: { label: "Draft 2", request: "Draft replies to Priya and Alex" }, rule: { id: "offer.drafts", label: "draft offers" } },
    { id: "s-lease", kind: "follow_up", title: "Sign Dana's lease renewal", detail: "Due Monday · PDF in Gmail", why: "Dana asked you to sign by Monday and it's still unsigned in your inbox", at: now - 26 * HOUR, offer: { label: "Open PDF", request: "Open the lease renewal from Dana" }, rule: { id: "followup.deadlines", label: "deadline reminders" } },
    { id: "s-planning", kind: "nudge", title: "Answer the planning invite", detail: "Quarterly planning · Thu 10:00", why: "The invite is 2 days out and Sam is still waiting on your answer", at: now - 5 * HOUR, offer: { label: "Accept", request: "Accept the Quarterly planning invite" }, rule: { id: "calendar.rsvp", label: "invite reminders" } },
    { id: "s-review", kind: "offer", title: "Summarise PR #41 before you review", detail: "maya-dev · 23 files changed", why: "You're the only reviewer and it touches billing", at: now - 2 * HOUR, offer: { label: "Summarise", request: "Summarise PR #41 Per-user homes and billing" }, rule: { id: "offer.summaries", label: "summary offers" } },
    { id: "s-focus", kind: "offer", title: "Block 2–4 PM for REM-212", detail: "Your afternoon is free · due tonight", why: "REM-212 is due tonight and 2–4 PM is your only free stretch", at: now - 30 * MIN, offer: { label: "Block it", request: "Block 2 to 4 PM today for REM-212" }, rule: { id: "offer.focus", label: "focus-time offers" } },
    { id: "s-jordan", kind: "nudge", title: "Lunch with Jordan moved to Souvla", detail: "Hayes St · 12 min walk", why: "Jordan updated the invite's location an hour ago", at: now - 60 * MIN, offer: { label: "Directions", request: "Open walking directions to Souvla on Hayes St" }, rule: { id: "calendar.changes", label: "event change alerts" } },
    { id: "s-passport", kind: "follow_up", title: "Book passport photos", detail: "On your Reminders for Saturday", why: "You added it to Reminders and CVS on Divisadero has slots Saturday morning", at: now - 3 * HOUR, offer: { label: "Find a slot", request: "Find a passport photo slot on Saturday morning near me" }, rule: { id: "followup.reminders", label: "reminder follow-ups" } },
    { id: "s-standup", kind: "offer", title: "Write tomorrow's standup notes", detail: "From what you shipped today", why: "You post standup notes most mornings and Remy saw 3 merged PRs today", at: now - 15 * MIN, offer: { label: "Write", request: "Write my standup notes from what I shipped today" }, rule: { id: "offer.standup", label: "standup offers" } },
  ]
  const calendars: CalendarSource[] = [
    { id: "google:karan@hey.com", name: "karan@hey.com", source: "googlecalendar", account: "Google Calendar", color: "#507EEC", writable: true, shown: true },
    { id: "mac:home", name: "Home", source: "mac", account: "iCloud, on this Mac", color: "#7BB32E", writable: true, shown: true },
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
    { id: "t11", list: "remy", title: "Passport photos", due: at(11, 0, 4), notes: "You said “remind me to get passport photos on Saturday”." },
    { id: "t12", list: "remy", title: "Send tax docs to Lena", due: at(0, 0, 9), due_all_day: true },
    { id: "t13", list: "linear:me", title: "REM-201 Fix wake word false positives", url: "https://linear.app", priority: "low" },
    { id: "t14", list: "mac:reminders", title: "Water the plants", due: at(9, 0), done: true },
  ]
  const events: CalEvent[] = []
  for (let day = -21; day <= 35; day++) {
    const dow = new Date(at(0, 0, day)).getDay()
    if (dow >= 1 && dow <= 5) events.push({ id: `std-${day}`, calendar: "google:karan@hey.com", title: "Standup", start: at(9, 30, day), end: at(9, 45, day), link: "https://zoom.us/j/1201", place: "Zoom" })
    if (dow === 1) events.push({ id: `plan-${day}`, calendar: "google:karan@hey.com", title: "Weekly planning", start: at(11, 0, day), end: at(12, 0, day), place: "Office · Room 4B" })
    if (dow === 3) events.push({ id: `lunch-${day}`, calendar: "google:karan@hey.com", title: "Lunch with Jordan", start: at(13, 0, day), end: at(14, 0, day), place: "Souvla, Hayes St", leave_by: at(12, 48, day), travel: "12 min walk" })
    if (dow === 2 || dow === 4) events.push({ id: `gym-${day}`, calendar: "mac:home", title: "Climbing", start: at(18, 30, day), end: at(20, 0, day), place: "Mission Cliffs", leave_by: at(18, 5, day), travel: "20 min drive" })
    if (dow === 6) events.push({ id: `brunch-${day}`, calendar: "mac:family", title: "Family brunch", start: at(10, 30, day), end: at(12, 0, day), place: "Zazie, Cole St" })
    if (dow === 0 && day % 14 === 0) events.push({ id: `call-${day}`, calendar: "mac:family", title: "Call Mom and Dad", start: at(17, 0, day), end: at(17, 30, day), link: "facetime://mom" })
  }
  events.push(
    { id: "design-review", calendar: "google:karan@hey.com", title: "Remy design review", start: now + 9 * MIN, end: now + 54 * MIN, link: "https://zoom.us/j/8812", place: "Zoom" },
    { id: "dinner", calendar: "mac:home", title: "Dinner with Maya", start: at(19, 0), end: at(21, 0), place: "Nopa, Divisadero", leave_by: at(18, 37), travel: "18 min drive, light traffic" },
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
    apps: [
      { app: "Calendar", granted: true },
      { app: "Reminders", granted: true },
      { app: "Mail", granted: true },
      { app: "Messages", granted: false },
      { app: "Spotify", granted: true },
      { app: "Safari", granted: true },
    ],
    liveMinutes: { used: 212, total: 600 },
  }

  const logo = (slug: string) => `https://logos.composio.dev/api/${slug}`
  const apps: ConnectedApp[] = [
    { slug: "gmail", name: "Gmail", logo: logo("gmail"), account: "karan@hey.com", status: "connected" },
    { slug: "slack", name: "Slack", logo: logo("slack"), account: "Northwind", status: "connected" },
    { slug: "googlecalendar", name: "Google Calendar", logo: logo("googlecalendar"), account: "karan@hey.com", status: "connected" },
    { slug: "github", name: "GitHub", logo: logo("github"), account: "karanvir", status: "connected" },
    { slug: "linear", name: "Linear", logo: logo("linear"), account: "Northwind", status: "connected" },
    { slug: "notion", name: "Notion", logo: logo("notion"), status: "needs_auth", error: "Sign-in expired" },
  ]

  const feed: FeedItem[] = [
    { id: "slack:C08:1732", app: "slack", kind: "mention", from: { name: "Priya Raman", handle: "#remy-launch" }, title: "Can you look at the onboarding copy before 4?", snippet: "I left comments on the second screen, mostly the permissions step.", at: now - 38 * MIN, url: "https://slack.com", why: "Asked you directly, with a 4 pm deadline", draft: "Looking now. I'll have notes on the permissions step before 4." },
    { id: "gmail:18f2a", app: "gmail", kind: "reply", from: { name: "Alex Chen" }, title: "Re: Friday design sync", snippet: "Does 3 pm work for you? I can book the big room.", at: now - 3 * HOUR, url: "https://mail.google.com", why: "He asked you a question 3 h ago", draft: "3 pm Friday works. Book the big room and I'll be there." },
    { id: "gmail:18f19", app: "gmail", kind: "reply", from: { name: "Dana Whitfield" }, title: "Lease renewal for 2026", snippet: "Attached is the renewal. Please sign by Monday so I can file it.", at: now - 26 * HOUR, due_at: now + 5 * 24 * HOUR, url: "https://mail.google.com", why: "Needs your signature by Monday", draft: "Thanks Dana, I'll sign it this weekend and send it back Sunday." },
    { id: "github:remy#41", app: "github", kind: "review", from: { name: "maya-dev" }, title: "Per-user homes and billing #41", snippet: "Review requested", at: now - 2 * HOUR, url: "https://github.com", why: "You're the only reviewer requested" },
    { id: "googlecalendar:qp", app: "googlecalendar", kind: "invite", from: { name: "Sam Lee" }, title: "Quarterly planning · Thu 10:00 AM", snippet: "You haven't replied", at: now - 5 * HOUR, why: "The invite is 2 days out and you haven't answered" },
    { id: "linear:REM-212", app: "linear", kind: "due", title: "REM-212 Ship the Home window prototype", snippet: "In progress · High", at: now - 24 * HOUR, due_at: now + 6 * HOUR, url: "https://linear.app", why: "Assigned to you, due tonight" },
  ]

  const place: Place = { city: "San Francisco", region: "California", country: "US", lat: 37.7749, lon: -122.4194, tz: "America/Los_Angeles", source: "ip" }

  return { facts, older, turns, agenda, activity, runs, confirms, suggestions, proactive, quick, settings, apps, feed, place, calendars, events, lists, tasks }
}

const deskSteps = ["Reading Wirecutter's pick", "Checking prices on Amazon", "Reading r/StandingDesk", "Writing the note"]

export class MockBrain implements Bridge {
  private listeners = new Set<(message: Inbound) => void>()
  private timers = new Set<ReturnType<typeof setTimeout>>()
  private data = seed(clock())
  private learning = true
  private hidden = new Set<string>()
  private drafted = new Set<string>()
  private muted: { app: string; id: string; name: string }[] = []
  private calRange = { from: 0, to: 0 }
  private feedItems() {
    return this.data.feed.filter((f) => !this.hidden.has(f.id) && !this.muted.some((m) => m.app === f.app && m.id === (f.from?.id ?? f.from?.name))).map((f) => (this.drafted.has(f.id) ? f : { ...f, draft: undefined }))
  }
  private emitCalendar(id?: string, delay = 260) {
    const { from, to } = this.calRange
    this.emit({ type: "calendar", id, from, to, calendars: this.data.calendars, events: this.data.events.filter((e) => e.end >= from && e.start <= to) }, delay)
  }
  private pendingBoot: Outbound[] = []
  mode: MockMode = "live"
  private paused = false
  private used = 0
  failWrites = false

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

  private later(fn: () => void, delay: number) {
    const timer = setTimeout(() => {
      this.timers.delete(timer)
      fn()
    }, delay)
    this.timers.add(timer)
  }

  setMode(mode: MockMode) {
    this.timers.forEach(clearTimeout)
    this.timers.clear()
    this.mode = mode
    this.data = seed(clock())
    if (mode === "empty") {
      this.data = { ...this.data, facts: [], older: [], turns: [], agenda: [], activity: [], runs: [], confirms: [], suggestions: [], quick: [], apps: [], feed: [], calendars: this.data.calendars.filter((c) => c.source === "remy"), events: [], lists: this.data.lists.filter((l) => l.source === "remy").map((l) => ({ ...l, default: true })), tasks: [] }
    }
    this.learning = true
    this.hidden.clear()
  }

  private async locate() {
    let place = this.data.place
    try {
      const res = await fetch("./geo")
      if (res.ok) {
        const geo = (await res.json()) as Partial<Place>
        if (geo.city && typeof geo.lat === "number") place = { ...place, ...geo, source: "ip" }
      }
    } catch {}
    this.emit({ type: "place", ...place }, 0)
  }

  async send(message: Outbound) {
    if (this.mode === "loading") {
      this.pendingBoot.push(message)
      return
    }
    const writes = ["reminder.complete", "feed.act", "apps.connect", "apps.disconnect", "history.delete", "request", "memory.update", "memory.forget", "memory.learning", "confirm.answer", "stop", "undo", "permission.request", "suggestion.act", "voice.start", "feed.send", "place.set", "quick.pin", "quick.remove", "pause", "suggestions.settings", "calendar.create", "calendar.update", "calendar.delete", "feed.unmute", "tasks.create", "tasks.update", "tasks.complete"]
    if (writes.includes(message.type) && (this.failWrites || this.mode === "offline")) {
      const text = this.mode === "offline" ? "Remy is offline. It'll retry when your Mac reconnects." : "Remy couldn't reach your Mac. Try again in a moment."
      return this.emit({ type: "error", id: message.id, error: text }, 420)
    }
    const d = this.data
    switch (message.type) {
      case "hello":
        if (this.mode === "offline") {
          this.emit({ type: "connection", state: "offline" }, 300)
          this.emit({ type: "settings", settings: d.settings }, 0)
          this.emit({ type: "agenda", items: d.agenda }, 0)
          this.emit({ type: "activity", items: d.activity }, 0)
          this.locate()
          return
        }
        this.emit({ type: "connection", state: "online" }, 220)
        this.locate()
        this.emit({ type: "settings", settings: d.settings }, 60)
        this.emit({ type: "agenda", items: d.agenda }, 90)
        this.emit({ type: "activity", items: d.activity }, 90)
        this.emit({ type: "quick", items: d.quick }, 120)
        this.emit({ type: "paused", paused: this.paused }, 60)
        d.runs.forEach((run) => this.emit({ type: "run", ...run }, 260))
        d.confirms.forEach((confirm) => {
          this.emit({ type: "confirm", ...confirm }, 280)
          this.later(() => this.clearConfirm(confirm.id, "expired"), confirm.expires_at - clock())
        })
        if (d.runs.some((r) => r.id === "run-desk")) this.tickDesk(0)
        return
      case "history.get":
        if (this.mode === "offline") return this.emit({ type: "error", id: message.id, error: "History is unavailable while Remy is offline." }, 500)
        if (!message.before) return this.emit({ type: "history", id: message.id, turns: d.turns, more: d.older.length > 0 }, 380)
        return this.emit({ type: "history", id: message.id, turns: d.older, more: false }, 650)
      case "apps.list":
        if (this.mode === "offline") return this.emit({ type: "error", id: message.id, error: "Connected apps are unavailable while Remy is offline." }, 400)
        return this.emit({ type: "apps", id: message.id, apps: d.apps }, 300)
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
      case "suggestions.get":
        if (this.mode === "offline") return
        this.used = d.suggestions.filter((s) => s.kind !== "brief").length
        return this.emit({ type: "suggestions", id: message.id, suggestions: d.suggestions, used: this.used }, 900)
      case "suggestion.act": {
        const s = d.suggestions.find((x) => x.id === message.suggestion)
        d.suggestions = d.suggestions.filter((x) => x.id !== message.suggestion)
        if (s && message.action === "accept" && s.offer) this.answer(message.id, s.offer.request, "typed")
        if (s?.rule && message.action === "never") {
          d.proactive = { ...d.proactive, muted: [...d.proactive.muted, s.rule] }
          this.emit({ type: "suggestions.settings", ...d.proactive }, 120)
        }
        return this.emit({ type: "suggestions", id: message.id, suggestions: d.suggestions, used: this.used }, 160)
      }
      case "suggestions.settings": {
        const { kinds, unmute, on, brief_at } = message
        d.proactive = { ...d.proactive, on: on ?? d.proactive.on, brief_at: brief_at ?? d.proactive.brief_at, kinds: { ...d.proactive.kinds, ...kinds }, muted: d.proactive.muted.filter((m) => m.id !== unmute) }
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
        d.place = message.place
        return this.emit({ type: "place", ...message.place }, 160)
      case "feed.draft":
        message.items.forEach((i) => this.drafted.add(i))
        return this.emit({ type: "feed", id: message.id, items: this.feedItems() }, 900)
      case "feed.mutes":
        return this.emit({ type: "feed.mutes", id: message.id, senders: this.muted }, 160)
      case "feed.unmute":
        this.muted = this.muted.filter((m) => !(m.app === message.app && m.id === message.sender))
        this.emit({ type: "feed.mutes", id: message.id, senders: this.muted }, 120)
        return this.emit({ type: "feed", items: this.feedItems() }, 160)
      case "tasks.get":
        return this.emit({ type: "tasks", id: message.id, lists: d.lists, tasks: d.tasks }, 420)
      case "tasks.create": {
        const task: Task = { ...message.task, id: `task-${clock()}` }
        d.tasks = [...d.tasks, task]
        const list = d.lists.find((l) => l.id === task.list)
        this.addActivity({ id: `a-${task.id}`, at: clock(), app: list?.source === "mac" ? "Reminders" : "Remy", text: `Added “${task.title}” to ${list?.name ?? "your tasks"}`, undoable: true, verified: true })
        return this.emit({ type: "tasks", id: message.id, lists: d.lists, tasks: d.tasks }, 260)
      }
      case "tasks.update":
        d.tasks = d.tasks.map((t) => (t.id === message.task.id ? message.task : t))
        return this.emit({ type: "tasks", id: message.id, lists: d.lists, tasks: d.tasks }, 200)
      case "tasks.complete":
        d.tasks = d.tasks.map((t) => (t.id === message.task ? { ...t, done: message.done } : t))
        return this.emit({ type: "tasks", id: message.id, lists: d.lists, tasks: d.tasks }, 200)
      case "calendar.get":
        this.calRange = { from: message.from, to: message.to }
        return this.emitCalendar(message.id, 320)
      case "calendar.show":
        d.calendars = d.calendars.map((c) => (c.id === message.calendar ? { ...c, shown: message.shown } : c))
        return this.emitCalendar(message.id, 80)
      case "calendar.create": {
        const event: CalEvent = { ...message.event, id: `ev-${clock()}` }
        d.events = [...d.events, event]
        this.addActivity({ id: `a-${event.id}`, at: clock(), app: d.calendars.find((c) => c.id === event.calendar)?.source === "mac" ? "Calendar" : "Remy", text: `Added “${event.title}” to your calendar`, undoable: true, verified: true })
        return this.emitCalendar(message.id)
      }
      case "calendar.update":
        if (!d.calendars.find((c) => c.id === message.event.calendar)?.writable) return this.emit({ type: "error", id: message.id, error: "That calendar is read-only." }, 200)
        d.events = d.events.map((e) => (e.id === message.event.id ? message.event : e))
        return this.emitCalendar(message.id)
      case "calendar.delete":
        d.events = d.events.filter((e) => e.id !== message.event)
        return this.emitCalendar(message.id)
      case "feed.send": {
        message.replies.forEach((r) => {
          const item = d.feed.find((f) => f.id === r.item)
          this.hidden.add(r.item)
          if (item) this.addActivity({ id: `a-${r.item}`, at: clock(), app: item.app === "slack" ? "Slack" : "Gmail", text: `Replied to ${item.from?.name ?? "them"}: “${r.text}”`, undoable: false, afterYes: true, verified: true, proof: { label: "View sent", url: item.url ?? item.app } })
        })
        return this.emit({ type: "feed", id: message.id, items: this.feedItems() }, 600)
      }
      case "apps.connect": {
        const known = (await loadCatalog()).apps.find((a) => a.s === message.slug)
        if (known?.a === "unavailable") return this.emit({ type: "apps.connect", id: message.id, error: "no_managed_auth", name: known.n }, 400)
        this.emit({ type: "apps.connect", id: message.id, url: `https://connect.composio.dev/link/${message.slug}` }, 350)
        this.later(() => {
          const app = { slug: message.slug, name: known?.n ?? message.slug, logo: `https://logos.composio.dev/api/${message.slug}`, status: "connected" as const }
          d.apps = [...d.apps.filter((a) => a.slug !== message.slug), app]
          this.emit({ type: "apps", apps: d.apps }, 0)
          if (message.slug === "gmail" && !d.feed.length) {
            d.feed = seed(clock()).feed.filter((f) => f.app === "gmail")
            this.emit({ type: "feed", items: d.feed }, 600)
          }
        }, 2200)
        return
      }
      case "apps.disconnect":
        d.apps = d.apps.filter((a) => a.slug !== message.slug)
        d.feed = d.feed.filter((f) => f.app !== message.slug)
        this.emit({ type: "feed", items: d.feed }, 200)
        return this.emit({ type: "apps", id: message.id, apps: d.apps }, 200)
      case "feed.get":
        if (this.mode === "offline") return this.emit({ type: "error", id: message.id, error: "Can't check your apps while Remy is offline." }, 400)
        return this.emit({ type: "feed", id: message.id, items: this.feedItems(), partial: this.mode === "live" ? d.apps.filter((a) => a.status === "connected" && !d.feed.some((f) => f.app === a.slug)).slice(0, 1).map((a) => a.slug) : undefined }, 700)
      case "feed.act": {
        const item = d.feed.find((f) => f.id === message.item)
        if (message.action === "done" || message.action === "snooze") this.hidden.add(message.item)
        if (item?.from && message.action === "mute") this.muted.push({ app: item.app, id: item.from.id ?? item.from.name, name: item.from.name })
        if (item && message.action === "reply") {
          const draft = item.app === "slack" ? "Looking now, I'll have notes on the permissions step before 4." : item.id === "gmail:18f2a" ? "3 pm Friday works. See you in the big room." : "Thanks Dana, I'll sign it this weekend."
          const confirm: Confirm = { id: `c-${item.id}`, prompt: `Reply to ${item.from?.name ?? "them"}: “${draft}”`, app: item.app === "slack" ? "Slack" : "Gmail", kind: "send", expires_at: clock() + 5 * MIN }
          d.confirms.push(confirm)
          this.emit({ type: "confirm", ...confirm }, 1100)
        }
        if (item && message.action === "rsvp") {
          const confirm: Confirm = { id: `c-${item.id}`, prompt: `Tell ${item.from?.name ?? "them"} you'll attend “Quarterly planning”?`, app: "Google Calendar", kind: "send", expires_at: clock() + 5 * MIN }
          d.confirms.push(confirm)
          this.emit({ type: "confirm", ...confirm }, 500)
        }
        return this.emit({ type: "feed", id: message.id, items: this.feedItems() }, 220)
      }
      case "history.delete": {
        const ids = d.turns.filter((t) => (message.turns ?? []).includes(t.id) || t.conversation === message.conversation).map((t) => t.id)
        d.turns = d.turns.filter((t) => !ids.includes(t.id))
        d.older = d.older.filter((t) => t.conversation !== message.conversation)
        return this.emit({ type: "history.deleted", id: message.id, turns: ids }, 200)
      }
      case "memory.list":
        if (this.mode === "offline") return this.emit({ type: "error", id: message.id, error: "Memory is unavailable while Remy is offline." }, 500)
        {
          const q = message.query?.trim().toLowerCase()
          return this.emit({ type: "memory", id: message.id, facts: q ? d.facts.filter((f) => f.text.toLowerCase().includes(q)) : d.facts, learning: this.learning }, q ? 180 : 420)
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
        return this.emit({ type: "memory", id: message.id, facts: d.facts, learning: this.learning, forgotten }, 260)
      }
      case "memory.learning":
        this.learning = message.on
        return this.emit({ type: "memory", id: message.id, facts: d.facts, learning: this.learning }, 200)
      case "confirm.answer": {
        const confirm = d.confirms.find((c) => c.id === message.id)
        this.clearConfirm(message.id, message.yes ? "yes" : "no")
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
      case "undo":
        d.activity = d.activity.map((a) => (a.id === message.activity ? { ...a, undone: true } : a))
        this.emit({ type: "activity", items: d.activity }, 280)
        return this.emit({ type: "ok", id: message.id }, 280)
      case "reminder.complete":
        d.agenda = d.agenda.filter((a) => a.id !== message.reminder)
        this.emit({ type: "agenda", items: d.agenda }, 200)
        return this.addActivity({ id: `a-${message.reminder}-${clock()}`, at: clock(), app: "Reminders", text: "Completed a reminder", undoable: true })
      case "permission.request":
        d.settings = { ...d.settings, apps: d.settings.apps.map((a) => (a.app === message.app ? { ...a, granted: true } : a)) }
        return this.emit({ type: "settings", settings: d.settings }, 1100)
      case "voice.start":
        return this.heyRemy()
      case "request":
        return this.answer(message.id, message.text, "typed")
      case "open":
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
      this.updateRun("run-desk", { step: deskSteps[step + 1], progress: Math.min(0.95, (run.progress ?? 0) + 0.18) })
      this.tickDesk(step + 1)
    }, 7000)
  }

  finishRun() {
    const run = this.data.runs.find((r) => r.id === "run-desk")
    if (!run || run.state !== "running") return
    this.updateRun("run-desk", { state: "done", step: "Saved to Notes", progress: 1 })
    this.addActivity({ id: `a-desk-${clock()}`, at: clock(), app: "Notes", text: "Saved “Standing desks under $600” with 3 picks", undoable: true })
    this.emit({ type: "turn", turn: { id: "r-305:remy:done", conversation: "c-live", at: clock(), who: "remy", text: "Your note is ready: Uplift V2 ($599), Fully Jarvis ($579) and Flexispot E7 ($449). The Uplift wins on stability.", actions: [{ tool: "notes.create", app: "Notes", summary: "Created “Standing desks under $600”" }] } }, 500)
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
    if (lower.includes("remind")) {
      reply = { ...reply, text: "Done. I'll remind you to call Mom at 6:00 PM.", actions: [{ tool: "reminders.add", app: "Reminders", summary: "Added “Call Mom” for 6:00 PM" }] }
      this.later(() => this.addActivity({ id: `a-${id}`, at: clock(), app: "Reminders", text: "Added “Call Mom” for 6:00 PM", undoable: true }), 1500)
    } else if (lower.includes("play") || lower.includes("music")) {
      reply = { ...reply, text: "Playing Focus on Spotify.", actions: [{ tool: "spotify.play", app: "Spotify", summary: "Played Focus" }] }
    } else if (lower.includes("brief me")) {
      reply = { ...reply, text: "Design review in a few minutes, lunch with Jordan, then dinner with Maya at Nopa. Priya needs the onboarding copy reviewed before 4, and rain starts mid-afternoon." }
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
