import { every, weekdays } from "@/lib/schedule"
import type { Entry, SavedContact, Step, Work } from "./model"

export const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR

export const patch = `diff --git a/brain/src/link.ts b/brain/src/link.ts
--- a/brain/src/link.ts
+++ b/brain/src/link.ts
@@ -41,6 +41,14 @@ export class HomeLink {
   private socket?: WebSocket
   private attempts = 0
\x20
-  private reconnect() {
-    setTimeout(() => this.open(), 5000)
+  /** Waits longer after each failure, and tries at once when the network comes back. */
+  private reconnect() {
+    const wait = Math.min(30_000, 500 * 2 ** this.attempts++)
+    this.timer = setTimeout(() => this.open(), wait + Math.random() * 250)
+  }
+
+  online() {
+    this.attempts = 0
+    clearTimeout(this.timer)
+    this.open()
   }
diff --git a/brain/test/link.test.ts b/brain/test/link.test.ts
--- a/brain/test/link.test.ts
+++ b/brain/test/link.test.ts
@@ -88,4 +88,11 @@ describe("HomeLink", () => {
   it("opens once", () => {
     expect(sockets).toHaveLength(1)
   })
+
+  it("tries at once when the network returns", () => {
+    link.dropped()
+    link.online()
+    vi.advanceTimersByTime(0)
+    expect(sockets).toHaveLength(2)
+  })
 })
`
/** What the steps of the preview printed or changed. */
export const prints: Record<string, string> = {
  search: "brain/src/link.ts:44:  private reconnect() {\nbrain/src/link.ts:61:    this.reconnect()\n",
  edit: patch,
  test: `
 RUN  v5.1.2 ~/Remy/work/rem-214/brain

 ✓ test/link.test.ts (19 tests) 412ms
   ✓ HomeLink > opens once
   ✓ HomeLink > waits longer after each failure
   ✓ HomeLink > tries at once when the network returns

 Test Files  1 passed (1)
      Tests  19 passed (19)
`,
  push: `To github.com:HunchoBarney/remy.git
 * [new branch]      rem-214/reconnect -> rem-214/reconnect
`,
  again: `
 RUN  v5.1.2 ~/Remy/work/rem-214/brain

${Array.from({ length: 19 }, (_, i) => ` ✓ test/link.test.ts > HomeLink > drop ${i + 1} of 19\n`).join("")}`,
}
const ran = (step: string, command: string, more: Partial<Step> = {}): Step => ({ text: (more.going ? "Running " : "Ran ") + command, output: command, id: { run: "run-reconnect", step }, command: true, more: true, ...more })

export function seed(now: number): { work: Work; entries: Map<string, Entry[]> } {
  const at = (ago: number) => now - ago
  const morning = new Date(now).setHours(7, 30, 0, 0)
  /** This morning's plan, or an hour ago when it is still earlier than that. */
  const planned = morning < now ? now - morning : HOUR
  const work: Work = {
    adds: "now",
    computers: [{ id: "rnr_studio", name: "STUDIO-PC", kind: "pc", online: true, engines: ["codex"], parallel: 4, seen_at: now, added_at: at(3 * DAY) }],
    coders: [
      { id: "rnr_studio", name: "STUDIO-PC", kind: "pc", online: true, files: true },
      { id: "dev_pc", name: "Gaming PC", kind: "pc", online: false },
      { id: "dev_mac", name: "MacBook Pro", kind: "mac", online: true, files: true },
    ],
    projects: [
      { id: "remy", name: "remy", key: "REM", repo: "HunchoBarney/remy", repos: [{ repo: "HunchoBarney/remy" }, { repo: "HunchoBarney/remy-skills" }], path: "~/Code/Remy", folders: [{ runner: "dev_mac", name: "~/Code/Remy" }, { runner: "dev_pc", name: "C:\\Code\\remy" }], branch: "main" },
      { id: "site", name: "remy-site", key: "SITE", repo: "HunchoBarney/remy-site", repos: [{ repo: "HunchoBarney/remy-site" }], path: "~/Code/remy-site", folders: [{ runner: "dev_mac", name: "~/Code/remy-site" }], branch: "main" },
      { id: "gaze", name: "gaze-voice", key: "GAZE", repo: "HunchoBarney/gaze-voice", repos: [{ repo: "HunchoBarney/gaze-voice" }], path: "~/Code/gaze-voice", folders: [{ runner: "dev_mac", name: "~/Code/gaze-voice" }], branch: "main" },
    ],
    agents: [
      { id: "remy", name: "Remy", face: -1, kind: "lead", role: "Runs everything with you", instructions: "" },
      { id: "patch", name: "Patch", face: 3, kind: "code", role: "Fixes and ships in remy", project: "remy", runner: "MacBook Pro", runner_id: "dev_mac", instructions: "Take issues labelled bug, one branch each. Run the tests before you open a pull request. Ask before merging." },
      { id: "juno", name: "Juno", face: 0, kind: "mail", role: "Reads your mail, drafts what deserves a reply", schedule: every(8 * 60), instructions: "Draft replies in my voice for people I know. Never answer newsletters or cold sales. Tell me about money, travel and anything due." },
      { id: "atlas", name: "Atlas", face: 1, kind: "plan", role: "Keeps your day possible", sees: "titles", asks: "scheduled", schedule: every(7 * 60 + 30), instructions: "Look at my calendar, to-dos and mail. Plan the day, flag clashes, and tell me when to leave." },
      { id: "scout", name: "Scout", face: 2, kind: "research", role: "Finds things out, calls if it has to", instructions: "Check at least two sources. Give me the answer first, then the links." },
      { id: "pixel", name: "Pixel", face: 5, kind: "code", role: "Looks after the website", project: "site", schedule: every(18 * 60, weekdays), runner: "MacBook Pro", paused: true, instructions: "Keep remy-site fast and its links working. Open small pull requests." },
    ],
    threads: [
      { id: "ship", spent: { tokens: 3261, runs: 1, reported: 1 }, title: "Get reconnecting solid before Friday", agent: "remy", at: at(2 * MIN), state: "running", step: "Waiting on Patch and two others", started_at: at(26 * MIN), project: "remy", issue: "i214" },
      { id: "reconnect", spent: { tokens: 18605, runs: 3, reported: 3 }, title: "Reconnect at once when the network returns", agent: "patch", at: at(MIN), state: "running", step: "Running 19 link tests", started_at: at(18 * MIN), parent: "ship", project: "remy", branch: "rem-214/reconnect", issue: "i214", added: 17, removed: 2, runner: "MacBook Pro", runner_id: "dev_mac",
        pull: { at: at(12 * MIN), number: 512, title: "Reconnect at once when the network returns", state: "open", url: "https://github.com/HunchoBarney/remy/pull/512", body: "The link waited a fixed 5 seconds after every drop. It now backs off from half a second, and tries straight away when the Mac says the network is back.", checks: [{ name: "brain", state: "pass", detail: "3m 12s" }, { name: "home", state: "pass", detail: "2m 41s" }, { name: "swift", state: "running", detail: "11m so far" }], comments: [{ by: "Capy review", file: "brain/src/link.ts:47", text: "Clear the timer in close() too, or a closed link can reopen itself." }] } },
      { id: "reconnect-ui", spent: { tokens: 0, runs: 1, reported: 0 }, title: "Say Connecting, not Offline, while it retries", agent: "patch", at: at(4 * MIN), state: "needs_you", step: "Asks which wording to use", started_at: at(17 * MIN), parent: "ship", project: "remy", branch: "rem-215/connecting-copy", issue: "i215", added: 12, removed: 9, runner: "MacBook Pro", runner_id: "dev_mac" },
      { id: "reconnect-logs", spent: { tokens: 4268, runs: 1, reported: 1 }, title: "Find why 3 sockets dropped yesterday", agent: "scout", at: at(9 * MIN), state: "done", step: "Laptop slept; not our bug", started_at: at(17 * MIN), parent: "ship", project: "remy" },
      { id: "kitchen", title: "Kitchen quote from Mike", agent: "juno", at: at(12 * MIN), state: "needs_you", step: "Draft ready to send" },
      { id: "store", title: "Does Best Buy have the 27-inch LG?", agent: "scout", at: at(34 * MIN), state: "running", step: "Checking the Emeryville store", started_at: at(3 * MIN) },
      { id: "chat-dmv", title: "What does the DMV renewal cost?", agent: "remy", at: at(70 * MIN), state: "done" },
      { id: "folders", spent: { tokens: 34910, runs: 3, reported: 2 }, title: "Accept worktrees and detached folders", agent: "patch", at: at(5 * HOUR), state: "done", project: "remy", branch: "rem-209/folders", issue: "i209", added: 214, removed: 61, unread: true, pull: { number: 509, title: "Accept worktrees and detached folders", state: "open", body: "Opens any Git folder on this Mac, including linked worktrees and folders with no branch checked out.", checks: [{ name: "swift", state: "pass", detail: "14m" }, { name: "remycode", state: "pass", detail: "6m" }] } },
      { id: "retry", spent: { tokens: 5120, runs: 1, reported: 1 }, title: "Retry a failed upload once", agent: "patch", at: at(7 * HOUR), state: "done", project: "remy", branch: "rem-207/retry-upload", added: 31, removed: 4, runner: "MacBook Pro", runner_id: "dev_mac", merge: { state: "ready" }, pull: { number: 507, title: "Retry a failed upload once", state: "open", url: "https://github.com/HunchoBarney/remy/pull/507", checks: [{ name: "Checks", state: "pass" }] } },
      { id: "day", title: "Plan for today", agent: "atlas", at: at(planned), state: "done" },
      { id: "links", spent: { tokens: 0, runs: 1, reported: 0 }, title: "Three dead links on the pricing page", agent: "pixel", at: at(DAY), state: "failed", step: "Tests couldn’t start", project: "site", branch: "site-31/links", issue: "s31" },
      { id: "trip", title: "Flights home for New Year", agent: "scout", at: at(2 * DAY), state: "done" },
    ],
    requests: [
      { id: "r-words", agent: "patch", kind: "question", title: "What should it say while it retries?", detail: "Today it says Offline after 5 seconds, even on a normal launch.", yes: "Answer", questions: [{ id: "words", text: "What should it say while it retries?", options: ["Connecting…", "Reconnecting…"], open: true }], at: at(4 * MIN), thread: "reconnect-ui", issue: "i215" },
      { id: "r-mike", agent: "juno", kind: "send", title: "Send to Mike Alvarez", facts: [{ label: "To", value: "mike@alvarezkitchens.example" }, { label: "Message", value: "Thanks Mike. $4,180 works if it includes the backsplash. Can you start the week of January 5?" }], mail: { edit: "Message", about: { kind: "mail", id: "kitchen", label: "Kitchen quote, final numbers?" }, names: { "mike@alvarezkitchens.example": "Mike Alvarez" } }, yes: "Send", at: at(12 * MIN), thread: "kitchen" },
      { id: "r-merge", agent: "patch", kind: "merge", title: "Merge remy#509 into main", detail: "Accept worktrees and detached folders · +214 −61 · all checks passed", yes: "Merge", at: at(5 * HOUR), thread: "folders", issue: "i209" },
    ],
    issues: issues(now, at),
    connections: [
      { id: "gmail-1", slug: "gmail", app: "Gmail", account: "karan@example.com", status: "connected", allowed: { remy: "act", juno: "act", atlas: "read" } },
      { id: "gmail-2", slug: "gmail", app: "Gmail", account: "hello@remy.example", status: "connected", allowed: { remy: "act", juno: "act" } },
      { id: "cal", slug: "googlecalendar", app: "Google Calendar", account: "karan@example.com", status: "connected", allowed: { remy: "act", atlas: "act", juno: "read" } },
      { id: "github", slug: "github", app: "GitHub", account: "HunchoBarney", status: "connected", allowed: { remy: "act", patch: "act", pixel: "act" } },
      { id: "todoist", slug: "todoist", app: "Todoist", account: "karan@example.com", status: "connected", allowed: { remy: "act", atlas: "act" } },
      { id: "slack", slug: "slack", app: "Slack", account: "Remy", status: "connected", allowed: { remy: "act", juno: "read" } },
      { id: "notion", slug: "notion", app: "Notion", account: "Karan’s Notion", status: "needs_auth", allowed: { remy: "act", scout: "read" } },
    ],
    did: [
      { id: "d1", at: at(6 * MIN), agent: "juno", app: "gmail", text: "Drafted a reply to Mike Alvarez", about: "Kitchen quote, final numbers?", why: "Mike asked for a yes by Wednesday and you’ve replied to him 14 times.", thread: "kitchen" },
      { id: "d2", at: at(11 * MIN), agent: "juno", app: "gmail", text: "Sorted 23 new emails, 3 worth a look", about: "Mike Alvarez, Dana Whitfield, DMV", why: "The other 20 are receipts, newsletters and sign-in codes. All of them are still in Inbox." },
      { id: "d3", at: at(18 * MIN), agent: "patch", app: "github", text: "Opened remy#512", about: "Reconnect at once when the network returns", thread: "reconnect" },
      { id: "d4", at: at(58 * MIN), agent: "remy", app: "googlecalendar", text: "Added the DMV deadline to Calendar", about: "Registration due December 28", undo: true, why: "It was in the renewal email from the DMV." },
      { id: "d5", at: at(2 * HOUR), agent: "remy", app: "gmail", text: "Archived 41 expired promotions", about: "Offers that ended before today", undo: true, why: "You allowed this on December 12. Nothing was deleted." },
      { id: "d6", at: at(5 * HOUR), agent: "patch", app: "github", text: "Opened remy#509", about: "Accept worktrees and detached folders", thread: "folders" },
      { id: "d7", at: at(planned), agent: "atlas", app: "googlecalendar", text: "Planned today around the dentist", about: "Moved deep work to 1 PM", undo: true, thread: "day", why: "Weekly planning at 11 left no gap longer than 40 minutes before lunch." },
      { id: "d8", at: at(15 * HOUR), agent: "scout", text: "Compared 11 flights home for New Year", about: "Cheapest direct is $218 on December 30", thread: "trip" },
      { id: "d9", at: at(18 * HOUR), agent: "juno", app: "gmail", text: "Replied to Alex Chen after your yes", about: "Friday design sync" },
      { id: "d10", at: at(20 * HOUR), agent: "pixel", text: "Couldn’t fix 3 dead links", about: "The tests wouldn’t start", thread: "links" },
    ],
  }
  work.did.sort((a, b) => b.at - a.at)
  return { work, entries: conversations(at, planned) }
}

function issues(now: number, at: (ago: number) => number): Work["issues"] {
  return [
    { id: "i214", key: "REM-214", title: "Reconnect at once when the network returns", body: "The app sits on Offline for 5 seconds after every drop. Try straight away when macOS says the network is back, and back off when it keeps failing.", state: "doing", priority: 4, labels: ["bug", "brain"], assignee: "patch", project: "remy", threads: ["ship", "reconnect"], at: at(3 * HOUR), comments: [{ id: "c1", by: "patch", at: at(18 * MIN), text: "Taking this. One branch for the link, one for the wording." }] },
    { id: "i215", key: "REM-215", title: "Say Connecting, not Offline, while it retries", state: "doing", priority: 3, labels: ["bug", "home"], assignee: "patch", project: "remy", parent: "i214", threads: ["reconnect-ui"], at: at(3 * HOUR) },
    { id: "i209", key: "REM-209", title: "Accept worktrees and detached folders", state: "review", priority: 3, labels: ["bug", "code"], assignee: "patch", project: "remy", threads: ["folders"], at: at(20 * HOUR) },
    { id: "i218", key: "REM-218", title: "Stop everything should stop coding tasks too", state: "todo", priority: 4, labels: ["bug", "code"], project: "remy", threads: [], at: at(2 * HOUR) },
    { id: "i219", key: "REM-219", title: "Search should find to-dos, events and bots", state: "todo", priority: 2, labels: ["home"], project: "remy", threads: [], at: at(2 * HOUR) },
    { id: "i220", key: "REM-220", title: "Sign-in ends on an error page", body: "ChatGPT sign-in succeeds, then the browser lands on a 503.", state: "todo", priority: 3, labels: ["bug", "code"], assignee: "patch", project: "remy", threads: [], at: at(4 * HOUR), blocked_by: ["i209"] },
    { id: "i221", key: "REM-221", title: "Read notes when I ask about them", state: "backlog", priority: 2, labels: ["brain"], project: "remy", threads: [], at: at(DAY) },
    { id: "i222", key: "REM-222", title: "Pick the model and effort per task", state: "backlog", priority: 1, labels: ["code"], project: "remy", threads: [], at: at(2 * DAY) },
    { id: "s31", key: "SITE-31", title: "Three dead links on the pricing page", state: "todo", priority: 2, labels: ["site"], assignee: "pixel", project: "site", threads: ["links"], at: at(DAY) },
    { id: "s32", key: "SITE-32", title: "Hero video stutters on Safari", state: "backlog", priority: 2, labels: ["site"], project: "site", threads: [], at: at(3 * DAY) },
    { id: "g8", key: "GAZE-8", title: "Calibrate in under 20 seconds", state: "backlog", priority: 1, labels: [], project: "gaze", threads: [], at: at(6 * DAY) },
    { id: "t1", key: "", title: "Renew car registration", state: "todo", priority: 3, labels: [], assignee: "me", threads: ["chat-dmv"], source: "todoist", due: new Date(new Date(now).getFullYear(), 11, 28, 12).getTime(), at: at(4 * DAY) },
    { id: "t2", key: "", title: "Review onboarding copy", state: "todo", priority: 2, labels: [], assignee: "me", threads: [], source: "asana", url: "https://app.asana.com", due: now + HOUR, at: at(DAY) },
    { id: "t3", key: "", title: "Book a dentist follow-up", state: "todo", priority: 0, labels: [], assignee: "me", threads: [], source: "remy", due: now + 3 * DAY, at: at(DAY) },
    { id: "t4", key: "", title: "Send Mum the photos", state: "todo", priority: 0, labels: [], assignee: "me", threads: [], source: "mac", at: at(2 * DAY) },
    { id: "i201", key: "REM-201", title: "Keep a coding task’s name after a restart", state: "done", priority: 3, labels: ["code"], assignee: "patch", project: "remy", threads: [], at: at(2 * DAY) },
  ]
}

function conversations(at: (ago: number) => number, planned: number) {
  let n = 0
  const e = (ago: number, entry: Record<string, unknown>) => ({ id: "e" + ++n, at: at(ago), ...entry }) as Entry
  return new Map<string, Entry[]>([
    ["ship", [
      e(26 * MIN, { kind: "you", text: "Remy keeps saying Offline when my wifi blips. I want reconnecting solid before Friday. Split it up if that’s faster." }),
      e(25 * MIN, { kind: "say", agent: "remy", text: "Three things are tangled here: how the link retries, what the app says while it retries, and why it dropped three times yesterday. I’ve put Patch on the first two in separate branches and Scout on the logs." }),
      e(25 * MIN, { kind: "team", text: "3 working on it", threads: ["reconnect", "reconnect-ui", "reconnect-logs"] }),
      e(9 * MIN, { kind: "say", agent: "remy", text: "Scout is back: yesterday’s drops were your Mac going to sleep, so nothing is wrong on the server. Patch’s fix covers waking up too.\n\nremy#512 is open and waiting on the Swift checks. The wording needs one answer from you." }),
      e(4 * MIN, { kind: "request", request: "r-words" }),
    ]],
    ["reconnect", [
      e(18 * MIN, { kind: "you", text: "REM-214. Retry at once when the network comes back, back off when it keeps failing. Add a test for both." }),
      e(17 * MIN, { kind: "steps", agent: "patch", label: "Read 6 files", items: [{ text: "brain/src/link.ts" }, { text: "brain/test/link.test.ts" }, { text: "nodes/mac/Sources/Remy/BrainLink.swift" }, ran("search", "rg reconnect brain/src", { ms: 90 })] }),
      e(16 * MIN, { kind: "say", agent: "patch", text: "The wait is a fixed 5 seconds, so even a half-second blip shows Offline. I’m making it start at half a second and double, and adding online() so the Mac can say the network is back." }),
      e(12 * MIN, { kind: "steps", agent: "patch", label: "Edited 2 files", items: [{ text: "Edited 2 files", id: { run: "run-reconnect", step: "edit" }, more: true }] }),
      e(8 * MIN, { kind: "steps", agent: "patch", label: "Tests passed, pushed the branch", items: [ran("test", "pnpm vitest run test/link.test.ts", { ms: 3_412 }), ran("push", "git push -u origin rem-214/reconnect", { ms: 1_870 })] }),
      e(8 * MIN, { kind: "say", agent: "patch", text: "remy#512 is open. A reviewer caught that a closed link could reopen itself, so I’m clearing the timer in close() and running the tests again." }),
      e(4_000, { kind: "steps", agent: "patch", label: "Running a command", items: [ran("again", "pnpm vitest run test/link.test.ts", { going: at(4_000) })] }),
    ]],
    ["reconnect-ui", [
      e(17 * MIN, { kind: "you", text: "REM-215. The app says Offline after 5 seconds even when it’s just connecting. Fix the wording and when it shows." }),
      e(10 * MIN, { kind: "say", agent: "patch", text: "It now waits until three tries have failed before it says Offline. Before that it needs a word of its own." }),
      e(4 * MIN, { kind: "request", request: "r-words" }),
    ]],
    ["reconnect-logs", [e(9 * MIN, { kind: "say", agent: "scout", text: "All three drops line up with the lid closing: 1:12 PM, 4:40 PM and 11:03 PM. The server saw a clean close each time." })]],
    ["kitchen", [
      e(13 * MIN, { kind: "say", agent: "juno", text: "Mike sent final numbers: $4,180, down from $4,600. He wants a yes by Wednesday to hold the week of January 5. The quote doesn’t mention the backsplash, so I asked." }),
      e(12 * MIN, { kind: "request", request: "r-mike" }),
    ]],
    ["store", [
      e(34 * MIN, { kind: "you", text: "See if Best Buy near me has the 27-inch LG 4K monitor today" }),
      e(3 * MIN, { kind: "steps", agent: "scout", label: "Checked 2 stores", items: [{ text: "Harrison St: sold out" }, { text: "Emeryville: page says 2 left" }] }),
      e(3 * MIN, { kind: "say", agent: "scout", text: "Emeryville’s page shows 2 left at $349. Those counts lag, so I’m checking pickup before you drive." }),
    ]],
    ["chat-dmv", [
      e(72 * MIN, { kind: "you", text: "How much is my registration renewal?" }),
      e(70 * MIN, { kind: "say", agent: "remy", text: "It depends on your car’s value and county, so your renewal notice shows the exact amount, according to dmv.ca.gov. The DMV emailed yours on December 8; it’s due December 28." }),
    ]],
    ["folders", [
      e(7 * HOUR, { kind: "you", text: "REM-209. My folders all get refused. Make worktrees and detached heads work." }),
      e(5 * HOUR, { kind: "say", agent: "patch", text: "Any Git folder opens now. I tried it on a linked worktree, a folder with no branch checked out, and one with LFS and Husky. remy#509 is ready and all checks passed." }),
      e(5 * HOUR, { kind: "request", request: "r-merge" }),
    ]],
    ["day", [e(planned, { kind: "say", agent: "atlas", text: "Leave for the dentist at 8:20. Standup overlaps it, so I’d send notes instead. Weekly planning is at 11 in Room 4B. Your first clear stretch is 1 to 4 PM: onboarding copy is due at 4." })]],
    ["links", [
      e(DAY + HOUR, { kind: "you", text: "Weekday check: broken links" }),
      e(DAY, { kind: "say", agent: "pixel", text: "Three links on the pricing page go nowhere. I couldn’t get the site’s tests to start: Node 20 is pinned and this Mac has 24. I haven’t changed anything." }),
    ]],
    ["trip", [e(2 * DAY, { kind: "say", agent: "scout", text: "Cheapest direct flight home is $218 on December 30 at 9:40 AM. December 31 is $304." })]],
  ])
}

export const contacts: SavedContact[] = [
  { id: "con_elena", name: "Dr. Elena Fuentes", title: "Dentist", company: "Fuentes Dental", emails: [], phones: [{ value: "+1 (415) 555-0163", label: "work" }], address: "480 Castro St\nSan Francisco, CA 94114", notes: "Cleaning every six months. Ask for the morning." },
  { id: "con_rose", name: "Rose Kang", emails: [{ value: "rose@example.org", label: "home" }], phones: [{ value: "+1 (604) 555-0171", label: "home" }], birthday: "--03-14" },
]
