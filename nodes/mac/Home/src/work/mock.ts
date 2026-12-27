import { clock } from "@/lib/clock"
import { every, weekdays } from "@/lib/schedule"
import { coderFor, codes, contactDraft, refusal } from "./from-core"
import type { FileInfo } from "./files"
import { blocked, chosenFor, editRepo, issueThread, live, withHelpers, withPlan, type About, type Answer, BRAIN, type Command, type Computer, type ContactDraft, type Entry, type Issue, type NewAgent, type Plan, type PlanDraftPiece, type PlanPiece, type Printed, type Request, type SavedContact, type Step, type StepId, type Thread, type Told, type Work, type Workspace } from "./model"
import type { WorkSource } from "./store"

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR

const patch = `diff --git a/brain/src/link.ts b/brain/src/link.ts
--- a/brain/src/link.ts
+++ b/brain/src/link.ts
@@ -41,6 +41,14 @@ export class HomeLink {
   private socket?: WebSocket
   private attempts = 0
 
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
const prints: Record<string, string> = {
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

function seed(now: number): { work: Work; entries: Map<string, Entry[]> } {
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
    issues: [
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
    ],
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
  let n = 0
  const e = (ago: number, entry: Record<string, unknown>) => ({ id: "e" + ++n, at: at(ago), ...entry }) as Entry
  const entries = new Map<string, Entry[]>([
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
  return { work, entries }
}

const contacts: SavedContact[] = [
  { id: "con_elena", name: "Dr. Elena Fuentes", title: "Dentist", company: "Fuentes Dental", emails: [], phones: [{ value: "+1 (415) 555-0163", label: "work" }], address: "480 Castro St\nSan Francisco, CA 94114", notes: "Cleaning every six months. Ask for the morning." },
  { id: "con_rose", name: "Rose Kang", emails: [{ value: "rose@example.org", label: "home" }], phones: [{ value: "+1 (604) 555-0171", label: "home" }], birthday: "--03-14" },
]

/** The preview's stand-in for the Brain and the Mac's runners: real data shapes, moving by themselves, with a way to make it slow, failing or gone. */
export class MockWork implements WorkSource {
  private work: Work
  private log: Map<string, Entry[]>
  private listeners = new Set<() => void>()
  private timers = new Set<ReturnType<typeof setTimeout>>()
  private n = 0
  /** How long an answer takes. */
  delay = 180
  failing = false
  /** Told when he says yes, so the preview's mail can show what was sent. */
  answered?: (request: Request, text?: string) => void

  private began = clock()

  constructor(mode: "live" | "empty" | "offline" = "live", private act?: (about: About, text: string) => { say: string; did?: { text: string; app: string }; todo?: string } | undefined) {
    const { work, entries } = seed(clock())
    this.log = entries
    this.work = mode === "empty" ? { agents: work.agents.slice(0, 1), threads: [], requests: [], issues: [], projects: [], connections: [], did: [], computers: [], coders: [], adds: "now", tells: true, deletes: true, reminds: true, contacts: [], plans: [], files: true } : { ...work, contacts, threads: work.threads.map(this.going), tells: true, deletes: true, reminds: true, plans: [], files: true, parallel: { [BRAIN]: 16, rnr_studio: 4, dev_pc: 2, dev_mac: 3 }, offline: mode === "offline" }
    if (mode === "live") this.drift()
  }

  read = () => this.work
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  entries = (thread: string) => this.log.get(thread) ?? none
  open = (thread: string) => {
    const now = this.work.threads.find((t) => t.id === thread)
    if (now?.unread) this.later(0, () => this.thread(thread, { unread: false }))
    return () => {}
  }
  workspace = async (thread: string): Promise<Workspace> => {
    await this.wait()
    const t = this.work.threads.find((x) => x.id === thread)
    return t?.added ? { patch } : {}
  }
  commands = async (thread: string) => { await this.wait(); return this.entries(thread).flatMap((e) => (e.kind === "steps" ? e.items.filter((step) => step.command) : [])) }
  output = async ({ step }: StepId) => {
    await this.wait()
    if (this.work.offline) throw new Error("MacBook Pro is offline. Open it there to see this.")
    return step === "again" ? prints.again.split("\n").slice(0, Math.floor((clock() - this.began) / 700)).join("\n") : prints[step] ?? ""
  }
  printed = async (run: string): Promise<{ printed: Printed[]; next?: number }> => {
    const steps = [...this.log.values()].flat().flatMap((e) => (e.kind === "steps" ? e.items.flatMap(({ id, command }) => (id?.run === run && command ? [id] : [])) : []))
    return { printed: await Promise.all(steps.reverse().map(async (id) => ({ step: id.step, text: await this.output(id) }))) }
  }
  /** The preview's PC runs the setup a few seconds after the code shows, and connects a little later. */
  private inviting?: Promise<void>
  invite = (another = false): Promise<void> => this.inviting ??= this.newCode(another).finally(() => { this.inviting = undefined })
  private async newCode(another: boolean) {
    if (!another && this.work.invite && this.work.invite.until > Date.now()) return
    await this.wait()
    if (this.work.offline) throw new Error("Remy is offline. Nothing was sent.")
    if (this.joins) this.later(this.joins, () => {
      const pc: Computer = { id: this.id("rnr"), name: "KARANVIR-PC", kind: "pc", online: false, engines: [], parallel: 1, added_at: clock() }
      this.set({ computers: [...this.work.computers, pc], invite: undefined, joined: pc.id })
      this.later(this.joins!, () => this.set({
        computers: this.work.computers.map((c) => (c.id === pc.id ? { ...c, online: true, engines: ["codex"], parallel: 4 } : c)),
        coders: [{ id: pc.id, name: pc.name, kind: "pc", online: true }, ...this.work.coders],
      }))
    })
    this.set({ invite: { code: "K7Q2-XPM4-9TRD", command: "irm https://brain.remy.example/pc | iex", until: Date.now() + 10 * MIN } })
  }
  /** What is in what he sent, given by whoever has it: the preview's window keeps it itself. */
  sent = new Map<string, Blob>()
  carry?: (file: FileInfo) => Promise<Blob | undefined>
  async upload(files: FileInfo[] = []) { for (const file of files) { const blob = await this.carry?.(file); if (blob) this.sent.set(file.id, blob) } }
  file = async ({ id }: FileInfo) => {
    await this.wait()
    const blob = this.sent.get(id)
    if (!blob) throw new Error("That file is gone.")
    return blob
  }
  private dropFile(id: string) {
    this.sent.delete(id)
    for (const [thread, entries] of this.log) this.log.set(thread, without(entries, id))
    this.set({ plans: this.work.plans?.map((p) => ({ ...p, files: p.files?.filter((file) => file.id !== id) })) })
  }
  private pictures = new Map<string, string>()
  photo = async (contact: string) => { await this.wait(); return this.pictures.get(contact) ?? "" }
  private keep(id: string, { photo, emails = [], phones = [], ...card }: ContactDraft) {
    if (photo) this.pictures.set(id, photo)
    else this.pictures.delete(id)
    this.set({ contacts: [...this.work.contacts!.filter((c) => c.id !== id), { ...card, id, emails, phones, ...(photo && { photo: ++this.n }) }] })
    return { id }
  }

  /** How long the preview's PC takes to join; it never does without this. */
  joins?: number
  dispose() { this.timers.forEach(clearTimeout) }
  setOffline(offline: boolean) { this.set({ offline }) }

  /** Each time a conversation gets going again is other work. */
  private going = (t: Thread): Thread => {
    const on = live(t.state) && t.state !== "queued"
    return on === Boolean(t.run) ? t : { ...t, run: on ? this.id("run") : undefined }
  }
  private set(change: Partial<Work>) {
    this.work = { ...this.work, ...change, ...(change.threads && { threads: change.threads.map(this.going) }) }
    this.listeners.forEach((l) => l())
    if (change.threads) this.advance()
  }
  private later(ms: number, fn: () => void) {
    const timer = setTimeout(() => { this.timers.delete(timer); fn() }, ms)
    this.timers.add(timer)
  }
  private wait = () => new Promise<void>((done) => this.later(this.delay, done))
  private id = (prefix: string) => prefix + "-new-" + ++this.n
  private thread(id: string, change: Partial<Thread>) {
    this.set({ threads: this.work.threads.map((t) => (t.id === id ? { ...t, ...change } : t)) })
  }
  private add(thread: string, entry: Record<string, unknown>) {
    this.log.set(thread, [...(this.log.get(thread) ?? []), { id: this.id("e"), at: clock(), ...entry } as Entry])
    this.thread(thread, { at: clock() })
  }

  /** Live work moves along by itself, a line at a time. */
  private drift() {
    const steps: Record<string, string[]> = {
      reconnect: ["Running 19 link tests", "Clearing the timer in close()", "Pushing to rem-214/reconnect", "Waiting for the Swift checks"],
      store: ["Checking the Emeryville store", "Looking at pickup times", "Comparing prices"],
    }
    let n = 0
    const tick = () => {
      n++
      for (const [id, list] of Object.entries(steps)) {
        if (this.work.threads.find((t) => t.id === id)?.state === "running") this.thread(id, { step: list[n % list.length] })
      }
      this.later(6000, tick)
    }
    this.later(6000, tick)
  }

  private dropThreads(gone: Thread[]) {
    if (gone.some((t) => live(t.state))) throw new Error("Stop its work before deleting this thread.")
    this.set({ threads: this.work.threads.filter((t) => !gone.includes(t)) })
  }

  private dropProject(gone: string) {
    const { threads, issues, projects, agents, plans } = this.work
    const its = ({ project }: { project?: string }) => project === gone
    if (threads.some((t) => its(t) && live(t.state))) throw new Error("Stop its work before deleting this project.")
    this.set({
      projects: projects.filter((p) => p.id !== gone), threads: threads.filter((t) => !its(t)), issues: issues.filter((i) => !its(i)), plans: plans?.filter((p) => !its(p)),
      agents: agents.map((a) => (its(a) ? { ...a, project: undefined, paused: true } : a)),
    })
  }
  private hold(t: Thread, text: string, files?: FileInfo[]): Answer {
    const run = this.id("run")
    this.add(t.id, { kind: "you", text, run, files })
    this.thread(t.id, { held: [...(t.held ?? []), { run, text: text.replace(/\s+/g, " ").trim().slice(0, 80) }] })
    return {}
  }
  private arrange(command: Extract<Command, { type: "thread.unsay" | "thread.set" | "thread.archive" }>): Answer {
    const { threads, archived = [] } = this.work
    if (command.type === "thread.set") this.thread(command.thread, chosenFor(command))
    else if (command.type === "thread.unsay") {
      this.log.set(command.thread, (this.log.get(command.thread) ?? []).map((e) => (e.kind === "you" && e.run === command.run ? { ...e, unsent: true } : e)))
      for (const id of command.files ?? []) this.dropFile(id)
      this.thread(command.thread, { held: threads.find((t) => t.id === command.thread)?.held?.filter(({ run }) => run !== command.run) })
    } else {
      const moves = (t: Thread) => command.threads.includes(t.id)
      this.set(command.away ? { threads: threads.filter((t) => !moves(t)), archived: [...threads.filter(moves), ...archived] } : { threads: [...archived.filter(moves), ...threads], archived: archived.filter((t) => !moves(t)) })
    }
    return {}
  }


  startsIssue(command: Extract<Command, { type: "issue.update" }>) {
    const { assignee, state } = command.patch
    if (!assignee || assignee === "me" || state !== "doing") return false
    const issue = this.work.issues.find(i => i.id === command.issue)
    if (!issue) return "That issue is gone."
    if (live(issueThread(this.work, issue)?.state)) return "Someone is already working on this issue."
    if (blocked(this.work, issue)) return "This issue is still blocked. Try again when the other work is done."
    return true
  }

  run = async (command: Command): Promise<Answer> => {
    await this.wait()
    if (this.work.offline) throw new Error("Remy is offline. Nothing was sent.")
    if (this.failing) throw new Error("Remy didn’t answer. Try again.")
    const now = clock()
    if ("files" in command && (command.type === "thread.start" || command.type === "thread.say" || command.type === "plan.create")) await this.upload(command.files)
    switch (command.type) {
      case "file.delete": this.dropFile(command.file); return {}
      case "thread.start": {
        const id = this.id("thread")
        const agent = this.work.agents.find((a) => a.id === command.agent)!
        const project = command.project ?? agent.project
        const issue = this.work.issues.find((i) => i.id === command.issue)
        const at = this.work.projects.find((p) => p.id === project)
        const code = codes(at, agent) && !command.about
        const runner = this.work.coders.find((c) => c.id === command.runner) ?? coderFor(this.work.coders, at, agent)
        const why = code && refusal(runner, at)
        if (why) throw new Error(why)
        const line = (command.text || command.files?.[0].name || "").split("\n")[0].slice(0, 70)
        const title = line.charAt(0).toUpperCase() + line.slice(1)
        this.log.set(id, [{ id: this.id("e"), at: now, kind: "you", text: command.text, files: command.files }])
        this.set({
          threads: [{ id, title: issue?.title ?? title, agent: agent.id, at: now, state: "running", step: code ? "Making a branch" : "Thinking", started_at: now, spent: { tokens: 0, runs: 1, reported: 0 }, ...(!command.about && { project }), about: command.about, issue: issue?.id, ...(command.effort && { effort: command.effort }), ...(command.looks && { looks: true as const }), ...(code && { branch: (issue?.key.toLowerCase() ?? "task") + "/" + title.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 24), runner: runner?.name, runner_id: runner?.id }) }, ...this.work.threads],
          issues: issue ? this.work.issues.map((i) => (i.id === issue.id ? { ...i, state: "doing", assignee: agent.id, threads: [id, ...i.threads] } : i)) : this.work.issues,
        })
        if (command.about) this.help(id, command.about, command.text)
        else this.play(id, agent.id, code)
        return { id }
      }
      case "thread.rename": this.thread(command.thread, { title: command.title }); return {}
      case "thread.unsay": case "thread.set": case "thread.archive": return this.arrange(command)
      case "thread.delete": if (!await command.undone) this.dropThreads(withHelpers(this.work.threads, command.thread)); return {}
      case "thread.say": {
        const t = this.work.threads.find((x) => x.id === command.thread)!, was = t.state
        if (command.held && live(was)) return this.hold(t, command.text, command.files)
        this.add(t.id, { kind: "you", text: command.text, files: command.files })
        this.thread(t.id, { state: "running", step: "Reading that", started_at: t.started_at ?? now })
        this.later(1600, () => {
          if (this.work.threads.find((x) => x.id === t.id)?.state !== "running") return
          this.add(t.id, { kind: "say", agent: t.agent, text: "Got it. I’ll work that in and keep going." })
          this.thread(t.id, { state: was === "running" ? "running" : "done", step: was === "running" ? "Picking up where it was" : undefined })
        })
        return {}
      }
      case "tell": {
        if (this.work.told?.some((t) => t.id === command.key)) return { id: command.key }
        const targets = command.runs.map((run): Told["targets"][number] => {
          const t = this.work.threads.find((one) => one.run === run)
          const reason = !t ? "It had already finished." : t.project !== command.project ? "It isn't in this project." : t.stopping ? "It's being stopped." : t.state === "needs_you" ? "It's waiting for your answer." : undefined
          return { run, thread: t?.id, title: t?.title ?? "", ...(reason ? { state: "missed", reason } : { state: "waiting" }) }
        })
        this.set({ told: [{ id: command.key, at: now, text: command.text, targets }, ...(this.work.told ?? [])] })
        targets.filter((t) => t.state === "waiting").forEach((target, i) => this.later(700 * (i + 1), () => {
          const there = this.work.threads.some((t) => t.run === target.run && !t.stopping)
          if (there) this.add(target.thread!, { kind: "you", text: command.text })
          const stopped = this.work.threads.some((t) => t.id === target.thread && (t.stopping || t.state === "stopped"))
          const now = there ? { state: "taken" as const } : { state: "missed" as const, reason: stopped ? "It was stopped." : "It had already finished." }
          this.set({ told: this.work.told!.map((told) => told.id === command.key ? { ...told, targets: told.targets.map((t) => (t.run === target.run ? { ...t, ...now } : t)) } : told) })
        }))
        return { id: command.key }
      }
      case "plan.create": return this.newPlan(command)
      case "plan.draft": this.plan(command.plan, { state: "drafting", reason: undefined }); this.draft(command.plan); return {}
      case "plan.update": this.plan(command.plan, { pieces: command.pieces }); return {}
      case "plan.start": {
        const plan = this.work.plans!.find((p) => p.id === command.plan)!
        if (plan.state === "ready") this.plan(plan.id, { state: "started", pieces: plan.pieces.map((p) => ({ ...p, state: "waiting" })) })
        this.advance()
        return {}
      }
      case "plan.go": {
        const plan = this.work.plans!.find((p) => p.id === command.plan)!
        this.plan(plan.id, { pieces: plan.pieces.map((p) => (p.id === command.piece && p.state === "blocked" ? this.begin(plan, p) : p)) })
        return {}
      }
      case "plan.rename": this.plan(command.plan, { title: command.title }); return {}
      case "plan.delete": {
        if (await command.undone) return {}
        if (command.everything) this.dropThreads(withPlan(this.work.threads, this.work.plans!.find((p) => p.id === command.plan)!))
        this.set({ plans: this.work.plans!.filter((p) => p.id !== command.plan) })
        return {}
      }
      case "pull.merge": {
        const t = this.work.threads.find((x) => x.id === command.thread)!, { merge, pull } = t
        if (merge?.state !== "ready" || !pull) return {}
        this.thread(t.id, { state: "running", step: "Checking the pull request", merge: { state: "asking" } })
        this.later(1200, () => {
          const request = this.id("r")
          if (this.work.threads.find((x) => x.id === t.id)?.state !== "running") return
          this.thread(t.id, { state: "needs_you", step: undefined })
          this.set({ requests: [{ id: request, agent: "remy", kind: "merge", title: `Merge pull request #${pull.number} into main?`, yes: "Merge", at: clock(), thread: t.id, facts: [
            { label: "Pull request", value: `#${pull.number} ${pull.title}` }, { label: "Repository", value: "HunchoBarney/remy" }, { label: "Branch", value: t.branch + " into main" },
            { label: "Commit", value: "4be1c0d27f9a3e58b6d1409c7a2f8e35d06b91c4\nTry the upload again once, by Patch" }, { label: "Changes", value: `2 files, ${t.added} lines added, ${t.removed} removed\n\nbrain/src/upload.ts\nbrain/test/upload.test.ts` },
            { label: "Checks", value: "All passed" }, { label: "Review", value: "None is required or asked for" }, { label: "How", value: "Squash: all of it becomes one commit on main" },
          ] }, ...this.work.requests] })
          this.add(t.id, { kind: "request", request })
        })
        return {}
      }
      case "stop": {
        const ids = new Set<string>()
        const add = (id: string) => { ids.add(id); this.work.threads.filter((t) => t.parent === id).forEach((t) => add(t.id)) }
        if (command.thread) add(command.thread)
        else this.work.threads.forEach((t) => ids.add(t.id))
        const stopped = this.work.threads.filter((t) => ids.has(t.id) && live(t.state))
        this.set({ threads: this.work.threads.map((t) => (stopped.includes(t) ? { ...t, state: "stopped", step: "You stopped it", merge: t.merge && { state: "ready" } } : t)), requests: this.work.requests.filter((r) => !stopped.some((t) => t.id === r.thread)) })
        return { unconfirmed: [] }
      }
      case "request.answer": {
        const request = this.work.requests.find((r) => r.id === command.request)
        if (!request) return {}
        this.set({ requests: this.work.requests.filter((r) => r !== request) })
        if (!request.thread) return {}
        const no = "yes" in command && !command.yes
        const answer = "answers" in command ? Object.values(command.answers).flat().join(", ") : "yes"
        if (!no) this.answered?.(request, "text" in command ? command.text : undefined)
        this.add(request.thread, { kind: "notice", text: no ? "You said no: " + request.title : request.kind === "question" ? "You chose “" + answer + "”" : "You said yes: " + request.title })
        if (request.kind === "merge" && !no) {
          this.thread(request.thread, { state: "done", merge: undefined, pull: { ...this.work.threads.find((t) => t.id === request.thread)!.pull!, state: "merged" } })
          this.set({ issues: this.work.issues.map((i) => (i.id === request.issue ? { ...i, state: "done" } : i)) })
        } else if (request.kind === "question") {
          this.thread(request.thread, { state: "running", step: "Using “" + answer + "”" })
          this.later(5000, () => this.thread(request.thread!, { state: "done", step: undefined }))
        } else this.thread(request.thread, { state: "done", step: undefined, ...(request.kind === "merge" && { merge: this.work.threads.find((t) => t.id === request.thread)?.merge && { state: "ready" } }) })
        if (request.kind === "send" && !no) this.set({ did: [{ id: this.id("d"), at: now, agent: request.agent, app: "gmail", text: request.title.replace("Send to", "Sent your reply to"), about: request.detail, thread: request.thread }, ...this.work.did] })
        return {}
      }
      case "issue.create": {
        const id = this.id("issue")
        const project = this.work.projects.find((p) => p.id === command.patch?.project)
        const key = project ? project.key + "-" + (Math.max(0, ...this.work.issues.filter((i) => i.project === project.id).map((i) => Number(i.key.split("-")[1]))) + 1) : ""
        const issue: Issue = { id, key, title: command.title, state: "todo", priority: 0, labels: [], threads: [], at: now, ...(!project && { assignee: "me", source: "remy" }), ...command.patch }
        this.set({ issues: [issue, ...this.work.issues] })
        return { id }
      }
      case "issue.update": {
        const before = this.work.issues.find((i) => i.id === command.issue)!
        const { assignee } = command.patch
        const starts = this.startsIssue(command)
        if (typeof starts === "string") throw new Error(starts)
        const at = this.work.projects.find((p) => p.id === before.project), who = this.work.agents.find((a) => a.id === assignee)
        const why = starts && codes(at, who) && refusal(coderFor(this.work.coders, at, who), at)
        if (why) throw new Error(why)
        this.set({ issues: this.work.issues.map((i) => (i === before ? { ...i, ...command.patch } : i)) })
        if (starts && assignee) {
          const { id } = await this.run({ type: "thread.start", text: "Work on this issue.", agent: assignee, project: before.project, issue: before.id })
          return { id }
        }
        return {}
      }
      case "issue.remind":
        this.set({ issues: this.work.issues.map((i) => (i.id === command.issue ? { ...i, remind_at: command.at } : i)) })
        return {}
      case "issue.delete":
        if (!await command.undone) this.set({ issues: this.work.issues.filter((i) => i.id !== command.issue) })
        return {}
      case "issue.comment":
        this.set({ issues: this.work.issues.map((i) => (i.id === command.issue ? { ...i, comments: [...(i.comments ?? []), { id: this.id("c"), by: "me", at: now, text: command.text }] } : i)) })
        return {}
      case "agent.create": {
        const id = this.id("agent")
        const { connections, ...agent }: NewAgent = command.agent
        this.set({
          agents: [...this.work.agents, { ...agent, id }],
          connections: this.work.connections.map((c) => (connections[c.id] ? { ...c, allowed: { ...c.allowed, [id]: connections[c.id] } } : c)),
        })
        return { id }
      }
      case "agent.update":
        this.set({ agents: this.work.agents.map((a) => (a.id === command.agent ? { ...a, ...command.patch } : a)) })
        return {}
      case "agent.run": {
        const agent = this.work.agents.find((a) => a.id === command.agent)!
        if (agent.paused) throw new Error(agent.name + " is paused. Resume it first.")
        const id = "thr_" + agent.id, there = this.work.threads.find((t) => t.id === id)
        if (live(there?.state)) return { id }
        const run = { at: clock(), state: "running" as const, step: "Run now", started_at: clock() }
        this.set({ threads: there ? this.work.threads.map((t) => (t.id === id ? { ...t, ...run } : t)) : [{ id, title: agent.name, agent: agent.id, project: agent.project, spent: { tokens: 0, runs: 1, reported: 0 }, ...run }, ...this.work.threads] })
        return { id }
      }
      case "agent.delete": {
        const agent = this.work.agents.find((a) => a.id === command.agent)!
        this.set({
          agents: this.work.agents.filter((a) => a.id !== agent.id),
          gone: [...(this.work.gone ?? []), { ...agent, schedule: undefined, deleted: true }],
          requests: this.work.requests.filter((r) => r.agent !== agent.id),
          threads: this.work.threads.map((t) => (t.agent === agent.id && live(t.state) ? { ...t, state: "stopped", step: undefined } : t)),
        })
        return {}
      }
      case "connection.allow":
        this.set({ connections: this.work.connections.map((c) => {
          if (c.id !== command.connection) return c
          const { [command.agent]: _, ...rest } = c.allowed
          return { ...c, allowed: command.access ? { ...rest, [command.agent]: command.access } : rest }
        }) })
        return {}
      case "project.create": {
        const id = "project-" + command.key
        if (!this.work.projects.some((p) => p.id === id)) this.set({ projects: [{ id, name: command.name, key: command.name.slice(0, 4).toUpperCase(), repos: [], branch: "main" }, ...this.work.projects] })
        return { id }
      }
      case "project.repo":
        this.set({ projects: this.work.projects.map((p) => (p.id === command.project ? editRepo(p, command.repo, command.remove) : p)) })
        return {}
      case "project.rename": this.set({ projects: this.work.projects.map((p) => (p.id === command.project ? { ...p, name: command.name } : p)) }); return {}
      case "project.delete": this.dropProject(command.project); return {}
      case "contact.create": return this.keep(this.id("con"), command.contact)
      case "contact.restore": return this.keep(command.contact, command.was)
      case "contact.update": {
        const before = this.work.contacts?.find((c) => c.id === command.contact)
        if (!before) throw new Error("That contact is gone.")
        const was = contactDraft(before, this.pictures.get(before.id))
        const next = { ...was, ...Object.fromEntries(Object.entries(command.set).map(([key, value]) => [key, value ?? undefined])) }
        this.keep(before.id, { ...next, name: next.name ?? "" })
        const now = this.work.contacts!.find((c) => c.id === before.id)!
        const keys = Object.keys(command.set) as (keyof ContactDraft)[]
        return { undo: { type: "contact.update", contact: before.id, set: Object.fromEntries(keys.map((key) => [key, was[key] ?? null])), was: Object.fromEntries(keys.map((key) => [key, now[key]])) } }
      }
      case "contact.delete": {
        const card = this.work.contacts?.find((c) => c.id === command.contact)
        if (!card) throw new Error("That contact is gone.")
        const was = contactDraft(card, this.pictures.get(card.id))
        this.pictures.delete(card.id)
        this.set({ contacts: this.work.contacts!.filter((c) => c !== card) })
        return { undo: { type: "contact.restore", contact: card.id, was } }
      }
      case "computer.remove": this.set({ computers: this.work.computers.filter((c) => c.id !== command.computer), coders: this.work.coders.filter((c) => c.id !== command.computer) }); return {}
      case "did.undo":
        this.set({ did: this.work.did.map((d) => (d.id === command.did ? { ...d, undone: true } : d)) })
        return {}
    }
  }

  private plan(id: string, change: Partial<Plan>) {
    this.set({ plans: this.work.plans!.map((p) => (p.id === id ? { ...p, ...change } : p)) })
  }
  private newPlan({ key, goal, files, project }: Extract<Command, { type: "plan.create" }>): Answer {
    const id = "pln-" + key
    if (!this.work.plans!.some((p) => p.id === id)) {
      this.set({ plans: [{ id, at: clock(), title: (goal || files?.[0].name || "").split("\n")[0].slice(0, 160), goal, files, project, state: "drafting", pieces: [] }, ...this.work.plans!] })
      this.draft(id)
    }
    return { id }
  }
  /** Remy's plan, a moment after he asks. */
  private draft(id: string) {
    this.later(2200, () => {
      const plan = this.work.plans!.find((p) => p.id === id)
      if (plan?.state !== "drafting") return
      const at = this.work.projects.find((p) => p.id === plan.project), bot = this.work.agents.find((a) => a.kind === "code" && a.project === plan.project)
      const coder = coderFor(this.work.coders, at, bot)?.id ?? BRAIN, codes = coder === BRAIN ? "remy" : bot?.id ?? "remy"
      const files = plan.files?.map((file) => file.id)
      this.plan(id, { state: "ready", pieces: ([
        { id: "p1", title: "Find what people ask for", text: "Read the last month of feedback mail. List the five things people ask for most, with a link to each.", agent: "scout", runner: BRAIN, after: [] },
        { id: "p2", title: "Check how it works now", text: "Read the code around this and write down how it works today, what it depends on and what could break.", agent: codes, runner: coder, after: [] },
        { id: "p3", title: "Build the change", text: "Make the change that answers the top request. Keep it small, add tests and open a pull request.", agent: codes, runner: coder, after: ["p1", "p2"] },
        { id: "p4", title: "Write the announcement", text: "Write three plain sentences about what changed and who it helps.", agent: "remy", runner: BRAIN, after: ["p3"] },
      ] satisfies PlanDraftPiece[]).map((p) => (files && p.runner !== BRAIN ? { ...p, files } : p)) })
    })
  }
  private begin(plan: Plan, piece: PlanPiece): PlanPiece {
    const thread = this.id("thread"), coder = this.work.coders.find((c) => c.id === piece.runner)
    this.log.set(thread, [{ id: this.id("e"), at: clock(), kind: "you", text: piece.text, files: plan.files?.filter(({ id }) => piece.files?.includes(id)) }])
    this.later(0, () => {
      this.set({ threads: [{ id: thread, title: piece.title, agent: piece.agent, at: clock(), state: "running", step: "Thinking", started_at: clock(), spent: { tokens: 0, runs: 1, reported: 0 }, project: plan.project, ...(coder && { runner: coder.name, runner_id: coder.id }) }, ...this.work.threads] })
      this.play(thread, piece.agent, Boolean(coder))
    })
    return { ...piece, state: "going", reason: undefined, thread }
  }
  /** Moves each started plan on from what its work did, as the brain does. */
  private advance() {
    for (const plan of this.work.plans ?? []) if (plan.state === "started") {
      let pieces = plan.pieces.map((p): PlanPiece => {
        const state = p.state === "going" ? this.work.threads.find((t) => t.id === p.thread)?.state : undefined
        return state === "done" || state === "failed" || state === "stopped" ? { ...p, state } : p
      })
      for (let moved = true; moved;) {
        moved = false
        pieces = pieces.map((p): PlanPiece => {
          if (p.state !== "waiting") return p
          const before = pieces.filter((other) => p.after.includes(other.id))
          const lost = before.find((other) => other.state === "failed" || other.state === "stopped" || other.state === "blocked")
          if (!lost && !before.every((other) => other.state === "done")) return p
          moved = true
          return lost ? { ...p, state: "blocked", reason: `“${lost.title}” ${lost.state === "failed" ? "failed" : lost.state === "stopped" ? "was stopped" : "is blocked"}.` } : this.begin(plan, p)
        })
      }
      if (pieces.some((p, i) => p !== plan.pieces[i])) this.plan(plan.id, { pieces, state: pieces.every((p) => p.state === "done") ? "done" : "started" })
    }
  }

  /** Remy acting on what was on screen when he asked. */
  private help(id: string, about: About, text: string) {
    this.later(1300, () => {
      if (this.work.threads.find((t) => t.id === id)?.state !== "running") return
      const done = this.act?.(about, text) ?? this.helped(about, text)
      this.add(id, { kind: "say", agent: "remy", text: done.say })
      this.thread(id, { state: "done", step: undefined })
      if (done.did) this.set({ did: [{ id: this.id("d"), at: clock(), agent: "remy", text: done.did.text, app: done.did.app, about: about.label, undo: true, thread: id }, ...this.work.did] })
      if (done.todo) void this.run({ type: "issue.create", title: done.todo })
    })
  }
  private helped(about: About, text: string): { say: string; did?: { text: string; app: string }; todo?: string } {
    if (about.kind === "agent" && /weekday/i.test(text)) {
      void this.run({ type: "agent.update", agent: about.id, patch: { schedule: every(9 * 60, weekdays) } })
      return { say: about.label + " now starts on weekdays at 9 AM." }
    }
    if (about.kind === "agent") {
      const did = this.work.did.filter((d) => d.agent === about.id).slice(0, 4)
      return { say: did.length ? about.label + " " + did.map((d) => d.text.charAt(0).toLowerCase() + d.text.slice(1)).join(", then ") + "." : about.label + " hasn’t done anything yet." }
    }
    if (about.kind === "issue" && /split/i.test(text)) {
      const issue = this.work.issues.find((i) => i.id === about.id)
      for (const title of ["Reproduce it with a test", "Make the change", "Check it on a real Mac"]) void this.run({ type: "issue.create", title, patch: { parent: about.id, project: issue?.project } })
      return { say: "Split into three smaller issues under this one." }
    }
    if (about.kind === "issue") {
      void this.run({ type: "issue.update", issue: about.id, patch: { assignee: "patch", state: "doing" } })
      return { say: "Patch is on it. You’ll see it under Working." }
    }
    if (about.kind === "thread" && /test/i.test(text)) {
      void this.run({ type: "thread.say", thread: about.id, text })
      return { say: "Passed on. The bot will add it before it finishes." }
    }
    if (about.kind === "thread") {
      const thread = this.work.threads.find((t) => t.id === about.id)
      const request = this.work.requests.find((r) => r.thread === about.id)
      const waiting = thread?.pull?.checks.filter((c) => c.state !== "pass").map((c) => c.name) ?? []
      if (/left|remain|next/i.test(text)) return { say: request ? "One thing, and it’s yours: " + request.title : thread?.pull?.state === "merged" ? "Nothing. It’s merged." : waiting.length ? "The " + waiting.join(" and ") + " checks, then a yes from you to merge remy#" + thread!.pull!.number + "." : thread?.step ? "It’s on this now: " + thread.step + "." : "Nothing. It’s finished." }
      if (thread?.id === "reconnect") return { say: "The link used to wait 5 seconds after every drop. It now tries again after half a second, waits longer each time it fails, and tries at once when the Mac says the network is back. Two files changed, and 19 tests pass." }
      const last = [...this.entries(about.id)].reverse().find((e) => e.kind === "say")
      return { say: last?.kind === "say" ? last.text : "It has only just started, so nothing has changed yet." }
    }
    if (/plan|tomorrow/i.test(text)) return { say: "Tomorrow is light: standup at 9:30, then nothing until the design review at 3. I’d use the morning for the lease and Mike’s quote, then merge remy#509.", did: { text: "Planned tomorrow", app: "googlecalendar" } }
    return { say: "Three things need you: Mike’s quote is waiting on a yes, Patch has a wording question, and remy#509 is ready to merge. The lease needs signing by Monday." }
  }

  private play(id: string, agent: string, code: boolean) {
    const running = () => this.work.threads.find((t) => t.id === id)?.state === "running"
    const at = (ms: number, fn: () => void) => this.later(ms, () => { if (running()) fn() })
    if (!code) {
      at(1800, () => {
        this.add(id, { kind: "say", agent, text: "On it. I’ll look through your mail, calendar and notes first, then come back with one answer." })
        this.thread(id, { step: "Looking through your mail" })
      })
      at(5200, () => {
        this.add(id, { kind: "say", agent, text: "This is the preview, so I can’t really look. In the app the answer lands here, with where it came from." })
        this.thread(id, { state: "done", step: undefined })
      })
      return
    }
    at(1200, () => { this.add(id, { kind: "say", agent, text: "I’ve made a branch and I’m reading the code around this first." }); this.thread(id, { step: "Reading 8 files" }) })
    at(4200, () => { this.add(id, { kind: "steps", agent, label: "Read 8 files", items: [{ text: "brain/src/link.ts" }, { text: "nodes/mac/Home/src/shell.tsx" }] }); this.thread(id, { step: "Editing brain/src/link.ts" }) })
    at(8200, () => this.thread(id, { added: 17, removed: 2, step: "Running the tests" }))
    at(12500, () => {
      this.add(id, { kind: "steps", agent, label: "19 tests passed", items: [{ text: "pnpm vitest run", output: "19 passed" }] })
      this.thread(id, { step: "Opening a pull request" })
    })
    at(15000, () => {
      const t = this.work.threads.find((x) => x.id === id)!
      const request = this.id("r")
      this.thread(id, { state: "needs_you", step: "Ready to merge", pull: { number: 520 + this.n, title: t.title, state: "open", checks: [{ name: "brain", state: "pass", detail: "3m" }, { name: "home", state: "pass", detail: "2m" }] } })
      this.set({
        requests: [{ id: request, agent, kind: "merge", title: "Merge " + (t.project ?? "") + "#" + (520 + this.n - 0), detail: t.title + " · +17 −2 · all checks passed", yes: "Merge", at: clock(), thread: id, issue: t.issue }, ...this.work.requests],
        issues: this.work.issues.map((i) => (i.id === t.issue ? { ...i, state: "review" } : i)),
      })
      this.add(id, { kind: "say", agent, text: "Done. The tests pass and the pull request is up." })
      this.add(id, { kind: "request", request })
    })
  }
}
const none: Entry[] = []
/** These lines once he removed a file from them. */
export const without = (entries: Entry[], id: string) => entries.map((e) => {
  if (e.kind !== "you" || !e.files?.some((file) => file.id === id)) return e
  const files = e.files.filter((file) => file.id !== id)
  return { ...e, files: files.length ? files : undefined, removed: (e.removed ?? 0) + 1 }
})
