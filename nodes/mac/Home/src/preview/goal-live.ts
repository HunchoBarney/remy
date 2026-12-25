import { clock } from "@/lib/clock"
import type { FileInfo } from "@/work/files"
import { without, type MockWork } from "@/work/mock"
import { chosenFor, live, type Agent, type Answer, type Command, type Entry, type Plan, type PlanPiece, type Pull, type Request, type Step as Did, type StepId, type Thread, type Work } from "@/work/model"
import type { WorkSource } from "@/work/store"

/** Slow enough to read each line, quick enough that one changes every few seconds. */
const PACE = 2500, MIN = 60_000
/** What it is doing, then what the log says once it is done: a verb, what it was on, and how that came out. */
type Step = [now: string, verb: string, on: string, out?: string]
interface Job { steps: Step[]; at: number; next: number; every: number; ends: string; pull?: Pull; /** The step that opens it. */ opens?: number; tells?: string }

const bot = (id: string, name: string, face: number): Agent => ({ id, name, face, kind: "code", role: "Works in remy", project: "remy", instructions: "" })
const team = [bot("wren", "Wren", 0), bot("fern", "Fern", 1), bot("otto", "Otto", 2), bot("kit", "Kit", 4), bot("bolt", "Bolt", 5), bot("echo", "Echo", 3), bot("moss", "Moss", 1)]
const pull = (number: number, title: string, state: Pull["state"] = "open", check: "pass" | "running" = "running"): Pull => ({ number, title, state, checks: [{ name: "Checks", state: check }] })

const jobs: Record<string, Omit<Job, "at" | "next">> = {
  bolt: { every: 3.4, ends: "Reconnects within a second of waking", pull: pull(514, "Reconnect after sleep"), tells: "Bolt has it reconnecting as soon as the Mac wakes. Moss will read it with Patch’s change.", steps: [["Waiting for the Mac build", "Built", "RemyLink", "41s"], ["Closing the lid 20 times", "Ran", "sleep-wake.test.ts", "20 of 20"], ["Reading the review notes", "Read", "review on #514", "2 notes"], ["Clearing the old timer", "Edited", "BrainLink.swift", "+4 −1"]] },
  patch: { every: 3.1, ends: "Reconnects as soon as Wi-Fi is back", pull: pull(515, "Reconnect when Wi-Fi returns"), opens: 6, tells: "Patch is finished: it reconnects the moment Wi-Fi is back. Moss is reading both changes now.", steps: [["Reading link.ts", "Read", "brain/src/link.ts", "142 lines"], ["Listening for Wi-Fi changes", "Edited", "brain/src/link.ts", "+17 −2"], ["Running 19 link tests", "Ran", "link.test.ts", "18 of 19"], ["Fixing a timer that never cleared", "Edited", "brain/src/link.ts", "+3 −1"], ["Running 19 link tests", "Ran", "link.test.ts", "19 of 19"], ["Opening a pull request", "Pushed", "rem-214/reconnect"], ["Waiting for checks on #515", "Checks", "#515", "Passed"]] },
  otto: { every: 4.3, ends: "5.2 s before, 0.6 s now", steps: [["Timing 50 drops on the old build", "Timed", "50 drops, old build", "5.2 s"], ["Building the new version", "Built", "main + #512", "1m 04s"], ["Timing 50 drops on the new build", "Timed", "50 drops, new build", "0.6 s"], ["Checking the slowest five", "Read", "slowest.json", "all under 1 s"]] },
  kit: { every: 3.8, ends: "No message lost in 200 drops", tells: "Kit dropped the connection 200 times and no message was lost.", steps: [["Dropping Wi-Fi every 10 seconds", "Ran", "drops, every 10 s", "50 of 50"], ["Losing one packet in five", "Ran", "20% packet loss", "50 of 50"], ["Switching to a phone hotspot", "Ran", "Wi-Fi to hotspot", "49 of 50"], ["Looking into one slow reconnect", "Read", "drop-137.log"], ["Trying that one again", "Ran", "Wi-Fi to hotspot", "50 of 50"], ["Writing down the results", "Wrote", "bad-wifi.md"]] },
  echo: { every: 4.1, ends: "Same fix on the iPhone", pull: pull(516, "Reconnect sooner on iPhone"), opens: 7, steps: [["Reading the iPhone’s connection code", "Read", "ios/Link.swift", "208 lines"], ["Moving the retry times over", "Edited", "ios/Link.swift", "+22 −9"], ["Building for iPhone 15", "Built", "Remy for iOS", "1m 32s"], ["Turning airplane mode on and off", "Ran", "airplane mode", "12 of 12"], ["Trying it on a train tunnel recording", "Ran", "tunnel.trace", "Passed"], ["Fixing one warning", "Edited", "ios/Link.swift", "+1 −1"], ["Opening a pull request", "Pushed", "rem-219/iphone"], ["Waiting for checks on #516", "Checks", "#516", "Passed"]] },
  pixel: { every: 3.2, ends: "Says it on all 9 screens", pull: pull(517, "Say what is happening while it retries"), opens: 3, steps: [["Changing the words on 9 screens", "Edited", "9 files", "+12 −9"], ["Taking pictures of each one", "Took", "9 pictures"], ["Running the screen tests", "Ran", "status.test.tsx", "14 of 14"], ["Waiting for checks on #517", "Checks", "#517", "Passed"]] },
  moss: { every: 4, ends: "Two small faults, both fixed", tells: "Moss read every change and found two small faults. Both are fixed.", steps: [["Reading #515", "Read", "#515", "3 files"], ["Reading #514", "Read", "#514", "2 files"], ["Trying to break the retry timer", "Ran", "closing while it retries", "1 fault"], ["Asking for a fix on #514", "Wrote", "a note on #514"], ["Reading the fix", "Read", "#514", "Fixed"], ["Running every test once more", "Ran", "all tests", "5,165 passed"]] },
  wren: { every: 3.3, ends: "Three sentences, ready to read", tells: "Everything is done. The release note is in Changes, ready for you to read.", pull: pull(518, "Release note: reconnecting"), opens: 2, steps: [["Reading what changed", "Read", "6 pull requests"], ["Writing the release note", "Wrote", "release-note.md", "3 sentences"], ["Checking the numbers against Otto’s", "Read", "timings.json", "Match"]] },
  site: { every: 4.6, ends: "Loads in 0.9 s, down from 2.8 s", pull: pull(88, "Faster pricing page"), opens: 6, steps: [["Measuring the page on a slow phone", "Measured", "/pricing", "2.8 s"], ["Finding what loads first", "Read", "network.har", "31 files"], ["Shrinking the pictures", "Edited", "6 pictures", "−1.4 MB"], ["Loading the video only when it’s needed", "Edited", "pricing.tsx", "+8 −3"], ["Measuring again", "Measured", "/pricing", "0.9 s"], ["Opening a pull request", "Pushed", "site-34/pricing"], ["Waiting for checks on #88", "Checks", "#88", "Passed"]] },
}
/** The command behind a step, if it ran one. */
const commandOf = (verb: string, on: string) => (verb === "Built" ? "xcodebuild -quiet -scheme '" + on + "'" : verb !== "Ran" ? undefined : /\.test\.tsx?$/.test(on) ? "npx vitest run " + on : /^\w+Tests$/.test(on) ? "swift test --filter " + on : undefined)
/** What a command printed `ms` after it began. */
function printsOf(on: string, out = "", ms = Infinity): string {
  const [, passed, all] = /^(\d+) of (\d+)$/.exec(out) ?? []
  const lines = all ? Array.from({ length: Number(all) }, (_, i) => (i < Number(passed) ? " ✓ " : " ✗ ") + on + " > case " + (i + 1)) : ["Compiling 214 files", "Linking " + on]
  const shown = lines.slice(0, Math.floor(ms / 400))
  return [...shown, ...(shown.length === lines.length ? ["", all ? passed + " passed" + (passed === all ? "" : ", " + (Number(all) - Number(passed)) + " failed") : "Build succeeded"] : [])].join("\n")
}
const tongues = "Spanish,French,German,Portuguese,Italian,Dutch,Polish,Turkish,Swedish,Danish,Norwegian,Finnish,Czech,Slovak,Hungarian,Romanian,Bulgarian,Greek,Ukrainian,Croatian,Serbian,Slovenian,Lithuanian,Latvian,Estonian,Japanese,Korean,Simplified Chinese,Traditional Chinese,Hindi,Punjabi,Bengali,Tamil,Urdu,Arabic,Hebrew,Thai,Vietnamese,Indonesian,Filipino".split(",")
const words = (n: number): Step[] => [["Reading 214 lines of text", "Read", "strings.json", "214 lines"], ["Translating the welcome screens", "Wrote", "welcome", "38 lines"], ["Translating settings", "Wrote", "settings", "91 lines"], ["Translating the messages", "Wrote", "messages", "85 lines"], ["Checking that every line fits", "Ran", "fit test", n % 3 ? "214 of 214" : "209 of 214"], ...(n % 3 ? [] : [["Shortening 5 lines", "Edited", "5 lines"] as Step]), ["Reading it all once more", "Read", "all 214 lines"]]

const titles: [id: string, title: string, agent: string, after: string[]][] = [
  ["p1", "Find why it dropped yesterday", "scout", []], ["p2", "List every screen that says Offline", "wren", []], ["p3", "Retry sooner after a drop", "patch", []], ["p4", "Keep messages typed while offline", "fern", []],
  ["p5", "Time how long it takes", "otto", ["p3"]], ["p6", "Reconnect when Wi-Fi returns", "patch", ["p3"]], ["p7", "Say what is happening while it retries", "pixel", ["p2"]], ["p8", "Reconnect after sleep", "bolt", ["p1"]],
  ["p9", "Test on bad Wi-Fi", "kit", ["p4"]], ["p10", "Bring the fix to the iPhone", "echo", ["p3"]], ["p11", "Read every change for mistakes", "moss", ["p6", "p8"]], ["p12", "Write the release note", "wren", ["p7", "p11"]],
]

/** Three goals that move while he watches, over the preview's other work: ten agents on a plan, one agent alone, and forty on one job. */
export class LiveGoals implements WorkSource {
  private threads: Thread[]
  private requests: Request[]
  private plan: Plan
  private log = new Map<string, Entry[]>()
  private jobs = new Map<string, Job>()
  private listeners = new Set<() => void>()
  private n = 0
  private shown?: Work
  private from?: Work
  private seeded: Set<string>

  constructor(private base: MockWork) {
    const now = clock(), ago = (m: number) => now - m * MIN
    this.seeded = new Set(base.read().threads.filter((t) => t.project).map((t) => t.id))
    const mac = { runner: "MacBook Pro", runner_id: "dev_mac" }
    const spent = (tokens: number) => ({ tokens, runs: 1, reported: 1 })
    const thread = (id: string, title: string, agent: string, state: Thread["state"], started: number, at: number, more: Partial<Thread> = {}): Thread => ({ id, title, agent, state, started_at: ago(started), at: ago(at), project: "remy", spent: spent(24_000 + ((id.length * 7919 + started * 1301) % 41_000)), run: live(state) ? "run-" + id : undefined, ...mac, ...more })
    const title = (id: string) => titles.find((t) => t[0] === id)![1]
    this.threads = [
      thread("lead", "Get reconnecting solid before Friday", "remy", "running", 26, 0, { step: undefined }),
      thread("t1", title("p1"), "scout", "done", 25, 19, { step: "The Mac was asleep, not offline" }),
      thread("t2", title("p2"), "wren", "done", 25, 16, { step: "9 screens say it" }),
      thread("t3", title("p3"), "patch", "done", 25, 11, { step: "First retry now takes half a second", branch: "rem-212/retry", added: 17, removed: 2, pull: pull(512, "Retry sooner after a drop", "merged", "pass") }),
      thread("t4", title("p4"), "fern", "done", 25, 8, { step: "Kept, and sent once it’s back", branch: "rem-213/keep", added: 64, removed: 11, pull: pull(513, "Keep messages typed while offline", "open", "pass") }),
      thread("t8", title("p8"), "bolt", "running", 18, 0, { branch: "rem-216/wake", added: 31, removed: 6, pull: jobs.bolt.pull }),
      thread("t7", title("p7"), "pixel", "needs_you", 15, 4, { step: "Asks which words to use", branch: "rem-215/words" }),
      thread("t6", title("p6"), "patch", "running", 10, 0, { branch: "rem-214/reconnect" }),
      thread("t5", title("p5"), "otto", "running", 9, 0),
      thread("t9", title("p9"), "kit", "running", 7, 0),
      thread("t10", title("p10"), "echo", "running", 6, 0, { branch: "rem-219/iphone" }),
      thread("site1", "Make the pricing page load faster", "pixel", "running", 4, 0, { project: "site", branch: "site-34/pricing" }),
      thread("cutoff", "Show the total in the cart", "patch", "stopped", 9, 1, { project: "site", branch: "site-35/total", step: "Remy closed while this was running.", cut: "run-cutoff" }),
      thread("died", "Sort the receipts by date", "scout", "failed", 9, 3, { project: "site", branch: "site-36/receipts", step: "Codex stopped unexpectedly. Reply here to go on from where it was." }),
      thread("inline", "Add a dark mode switch", "juno", "queued", 2, 0, { project: "site", step: "This Mac is low on memory · 1st in line", started_at: undefined, spent: { tokens: 0, runs: 0, reported: 0 } }),
      thread("writes", "Explain how search works", "scout", "running", 2, 0, { project: "site" }),
      thread("halfway", "Explain how sign-in works", "scout", "stopped", 6, 4, { project: "site", step: "Stopped" }),
      thread("words", "Translate the app into 40 languages", "remy", "running", 12, 0, { project: "gaze" }),
      ...tongues.map((name, i) => thread("w" + i, name, ["patch", "scout", "wren", "fern", "otto", "kit"][i % 6], i < 8 ? "done" : i < 36 ? "running" : "queued", 11.5 - i * 0.02, i < 8 ? 6 - i * 0.6 : 0, { project: "gaze", parent: "words", ...(i < 8 && { step: "All 214 lines fit" }), ...(i >= 36 && { started_at: undefined, step: "Waiting for a computer", spent: { tokens: 0, runs: 0, reported: 0 } }) })),
      thread("folders", "Accept worktrees and detached folders", "patch", "done", 420, 300, { added: 214, removed: 61, pull: pull(509, "Accept worktrees and detached folders", "merged", "pass"), step: "Any Git folder opens now" }),
      thread("retry", "Retry a failed upload once", "patch", "done", 460, 420, { added: 31, removed: 4, pull: pull(507, "Retry a failed upload once", "open", "pass"), step: "Tries once more, then says so" }),
      thread("leak", "Find the leak in the audio player", "scout", "done", 26 * 60, 25 * 60, { project: "gaze", step: "It keeps every buffer it plays" }),
    ]
    const at: Record<string, string> = { p1: "t1", p2: "t2", p3: "t3", p4: "t4", p5: "t5", p6: "t6", p7: "t7", p8: "t8", p9: "t9", p10: "t10" }
    this.plan = { id: "plan-link", at: ago(26), title: "Get reconnecting solid before Friday", goal: "Get reconnecting solid before Friday", project: "remy", state: "started", thread: "lead", pieces: titles.map(([id, title, agent, after], i): PlanPiece => ({ id, title, text: title, agent, runner: "dev_mac", after, state: i < 4 ? "done" : i < 10 ? "going" : "waiting", thread: at[id] })) }
    this.requests = [{ id: "ask-words", agent: "pixel", kind: "question", title: "What should it say while it retries?", detail: "It says Offline after 5 seconds, even on a normal start.", yes: "Answer", questions: [{ id: "words", text: "What should it say while it retries?", options: ["Connecting…", "Reconnecting…"], open: true }], at: ago(4), thread: "t7" }]
    const e = (m: number, entry: object) => ({ id: "l" + ++this.n, at: ago(m), ...entry }) as Entry
    const say = (m: number, text: string, agent = "remy") => e(m, { kind: "say", agent, text })
    const you = (m: number, text: string) => e(m, { kind: "you", text })
    const did = (m: number, [, label, text, output]: Step) => e(m, { kind: "steps", agent: "", label, items: [this.did(["", label, text, output])] })
    this.log.set("lead", [you(26, "Remy says Offline whenever my Wi-Fi blips. Get reconnecting solid before Friday."), say(25.5, "I split it into 12 tasks. Four can start now, and the rest follow as those finish."), say(10.9, "Patch cut the first retry to half a second. That frees up the Wi-Fi fix, the timing and the iPhone.")])
    this.log.set("words", [you(12, "Translate the app into 40 languages. Keep every line short enough to fit."), say(11.8, "One agent for each language. Each one also checks that its lines fit.")])
    this.log.set("site1", [you(4, "The pricing page is slow on my phone. Make it load faster.")])
    this.log.set("cutoff", [you(9, "Show the total at the bottom of the cart."), did(8.6, ["", "Read", "src/cart.tsx", "118 lines"]), say(8, "The cart adds up its items in two places. I’ll make one total and use it in both.", "patch"), did(6, ["", "Edited", "src/cart.tsx", "+14 −6"]), did(3, ["", "Ran", "npm test"]), e(1, { kind: "notice", text: "Remy closed while this was running." })])
    this.log.set("died", [you(9, "Sort the receipts by date, newest first."), did(8.6, ["", "Read", "src/receipts.ts", "64 lines"]), did(6, ["", "Edited", "src/receipts.ts", "+5 −1"]), e(3, { kind: "notice", text: "Codex stopped unexpectedly. Reply here to go on from where it was." })])
    this.log.set("inline", [you(2, "Add a dark mode switch to Settings.")])
    this.log.set("writes", [you(2, "Explain how search works, and why it feels slow."), did(1.6, ["", "Read", "src/search", "3 files"]), say(0.2, "The search has three parts:\n\n- `src/search/index.ts` reads every note once and keeps its words.\n- `src/search/rank.ts` puts the best matches first.\n- `src/search/box.tsx` asks again on every letter you type.\n\nThat last one is why it feels slow. Each letter starts a new search before the one", "scout")])
    this.log.set("halfway", [you(6, "Explain how sign-in works."), did(5.6, ["", "Read", "src/auth/session.ts", "96 lines"]), say(4.2, "Sign-in goes through `src/auth/session.ts`. It keeps a session for 30 days, and every page asks it first.\n\nThere are two ways in:\n\n1. A link by email, which works for 15 minutes.\n2. A passkey, which", "scout"), e(4, { kind: "notice", text: "Stopped" })])
    this.log.set("folders", [you(420, "My folders all get refused. Make worktrees work."), say(300, "Any Git folder opens now, including worktrees and folders with no branch checked out.", "patch")])
    this.log.set("retry", [you(460, "Uploads give up on the first error. Try once more."), say(420, "It tries once more after two seconds, then says what went wrong.", "patch")])
    this.log.set("leak", [you(26 * 60, "The player uses more and more memory."), say(25 * 60, "It keeps every buffer it has played. Letting go of them after 30 seconds fixes it.", "scout")])
    this.log.set("t6", [you(10, "Reconnect at once when Wi-Fi comes back. Back off when it keeps failing. Add a test for both."), did(9.6, ["", "Read", "nodes/mac/Sources/Remy/BrainLink.swift", "310 lines"]), did(9.2, ["", "Searched", "reconnect in brain/src", "6 places"]), say(8.8, "It waits a fixed 5 seconds, so even a half-second blip shows Offline. I’ll have macOS say when the network is back.", "patch"), did(6, ["", "Edited", "nodes/mac/Sources/Remy/BrainLink.swift", "+11 −3"]), did(4, ["", "Ran", "BrainLinkTests", "8 of 8"])])
    this.log.set("t7", [you(15, "Say what is happening while it retries, on every screen Wren listed."), did(14, ["", "Read", "9 screens"]), say(5, "It should only say Offline after three failed tries. Until then it needs a word of its own.", "pixel")])
    this.log.set("t8", [you(18, "Reconnect as soon as the Mac wakes."), did(15, ["", "Edited", "BrainLink.swift", "+27 −5"]), did(9, ["", "Pushed", "rem-216/wake"])])
    const start = (id: string, job: string, wait: number, skip = 0) => this.begin(id, jobs[job], wait, skip)
    start("t8", "bolt", 1, 0); start("t6", "patch", 2, 1); start("t5", "otto", 3, 0); start("t9", "kit", 1.5, 1); start("t10", "echo", 2.6, 2); start("site1", "site", 2, 1)
    tongues.forEach((_, i) => { if (i >= 8 && i < 36) this.begin("w" + i, { steps: words(i), every: 4 + ((i * 7) % 11), ends: "All 214 lines fit" }, 1 + ((i * 5) % 9), (i * 3) % 4) })
    base.subscribe(() => this.tell())
    setInterval(this.tick, 400)
  }

  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  read = () => {
    const base = this.base.read()
    if (this.shown && this.from === base) return this.shown
    this.from = base
    const gone = new Set(this.seeded)
    return this.shown = { ...base, archived: [...this.archived, ...(base.archived ?? [])], agents: [...base.agents, ...team], threads: [...this.threads, ...base.threads.filter((t) => !gone.has(t.id))], requests: [...this.requests, ...base.requests.filter((r) => !r.thread || !gone.has(r.thread))], plans: [this.plan, ...(base.plans ?? [])] }
  }
  entries = (thread: string) => this.log.get(thread) ?? this.base.entries(thread)
  open = (thread: string) => (this.log.has(thread) ? () => {} : this.base.open(thread))
  workspace = async (thread: string) => {
    const t = this.threads.find((x) => x.id === thread)
    if (!t) return this.base.workspace(thread)
    return t.added ? this.base.workspace("reconnect") : {}
  }
  file = (file: FileInfo) => this.base.file(file)
  invite = (another?: boolean) => this.base.invite(another)
  commands = async (thread: string) => (this.log.has(thread) ? this.log.get(thread)!.flatMap((e) => (e.kind === "steps" ? e.items.filter((step) => step.command) : [])) : this.base.commands(thread))
  output = async (id: StepId) => {
    const one = this.ran.get(id.step)
    return one ? printsOf(one.on, one.out, one.step.going === undefined ? undefined : clock() - one.step.going) : this.base.output(id)
  }
  printed = async (run: string) => (run === "live" ? { printed: await Promise.all([...this.ran.keys()].reverse().map(async (step) => ({ step, text: await this.output({ run, step }) }))) } : this.base.printed(run))

  run = async (command: Command): Promise<Answer> => {
    if (command.type === "stop") {
      const ids = new Set(command.thread ? [command.thread, ...this.threads.filter((t) => t.parent === command.thread || (command.thread === "lead" && this.plan.pieces.some((p) => p.thread === t.id))).map((t) => t.id)] : this.threads.map((t) => t.id))
      this.change((t) => (ids.has(t.id) && live(t.state) ? { state: "stopped", step: "You stopped it", at: clock(), run: undefined } : undefined))
      ids.forEach((id) => { this.jobs.delete(id); this.went(id, (step) => ({ ...step, going: undefined, failed: true })); this.piece(id, { state: "stopped" }) })
      this.requests = this.requests.filter((r) => !ids.has(r.thread!))
      this.tell()
      return command.thread ? { unconfirmed: [] } : this.base.run(command)
    }
    if (command.type === "thread.say" && this.threads.some((t) => t.id === command.thread)) {
      const t = this.threads.find((x) => x.id === command.thread)!
      await this.base.upload(command.files)
      if (command.held && live(t.state)) {
        const run = "later" + ++this.n
        this.add(t.id, { kind: "you", text: command.text, files: command.files, run })
        this.change((x) => (x === t ? { held: [...(t.held ?? []), { run, text: command.text }] } : undefined))
        this.tell()
        return {}
      }
      this.add(t.id, { kind: "you", text: command.text, files: command.files })
      this.tell()
      const busy = this.threads.filter((x) => x.state === "running" && x.id !== t.id && (x.parent === t.id || (t.id === "lead" && this.plan.pieces.some((p) => p.thread === x.id)))).length
      setTimeout(() => { this.add(t.id, { kind: "say", agent: t.agent, text: busy ? `I’ve told the ${busy} agents working on it.` : "Got it. I’ll work that in." }); this.tell() }, 1600)
      return {}
    }
    if (command.type === "thread.unsay" && this.threads.some((t) => t.id === command.thread)) {
      this.log.set(command.thread, this.log.get(command.thread)!.map((e) => (e.kind === "you" && e.run === command.run ? { ...e, files: undefined, unsent: true } : e)))
      this.change((t) => (t.id === command.thread ? { held: t.held?.filter(({ run }) => run !== command.run) } : undefined))
      this.tell()
      return {}
    }
    if (command.type === "file.delete") {
      for (const [thread, entries] of this.log) this.log.set(thread, without(entries, command.file))
      this.tell()
    }
    if (command.type === "thread.set" && this.threads.some((t) => t.id === command.thread)) {
      this.change((t) => (t.id === command.thread ? chosenFor(command) : undefined))
      this.tell()
      return {}
    }
    if (command.type === "thread.archive" && [...this.threads, ...this.archived].some((t) => command.threads.includes(t.id))) {
      const moves = (t: Thread) => command.threads.includes(t.id), { threads, archived } = this
      this.threads = command.away ? threads.filter((t) => !moves(t)) : [...archived.filter(moves), ...threads]
      this.archived = command.away ? [...threads.filter(moves), ...archived] : archived.filter((t) => !moves(t))
      this.tell()
      return {}
    }
    if (command.type === "request.answer" && command.request === "ask-words") {
      const said = "answers" in command ? Object.values(command.answers).flat().join(", ") : ""
      this.requests = []
      this.add("t7", { kind: "you", text: said })
      this.add("lead", { kind: "notice", text: `You told Pixel “${said}”` })
      this.change((t) => (t.id === "t7" ? { state: "running", step: "Using “" + said + "”" } : undefined))
      this.begin("t7", jobs.pixel, 2.5)
      this.tell()
      return {}
    }
    return this.base.run(command)
  }

  private archived: Thread[] = []
  /** The commands that ran or run, by the name of their step. */
  private ran = new Map<string, { step: Did; on: string; out?: string }>()
  /** A step as the log shows it, `since` when it goes on. */
  private did([, verb, on, out]: Step, since?: number): Did {
    const command = commandOf(verb, on)
    if (!command) return { text: verb + " " + on, output: out }
    const [, passed, all] = /^(\d+) of (\d+)$/.exec(out ?? "") ?? [], name = "s" + ++this.n
    const step: Did = { text: (since ? "Running " : "Ran ") + command, output: command, id: { run: "live", step: name }, command: true, more: true, ...(since ? { going: since } : { ms: 4_000 + (this.n * 733) % 9_000, exit: passed === all ? 0 : 1 }) }
    this.ran.set(name, { step, on, out })
    return step
  }
  /** Changes the step that goes on in a log. Says whether there was one. */
  private went(thread: string, to: (step: Did) => Did) {
    const log = this.log.get(thread) ?? [], at = log.findIndex((e) => e.kind === "steps" && e.items[0].going !== undefined), e = log[at]
    if (e?.kind !== "steps") return false
    const step = to(e.items[0]), one = this.ran.get(step.id!.step)!
    this.ran.set(step.id!.step, { ...one, step })
    this.log.set(thread, log.map((was) => (was === e ? { ...e, items: [step] } : was)))
    return true
  }
  private goes(id: string, step?: Step) { if (step && commandOf(step[1], step[2])) this.add(id, { kind: "steps", agent: "", label: step[1], items: [this.did(step, clock())] }) }
  private tell() { this.shown = undefined; this.listeners.forEach((l) => l()) }
  private add(thread: string, entry: object) { this.log.set(thread, [...(this.log.get(thread) ?? []), { id: "l" + ++this.n, at: clock(), ...entry } as Entry]) }
  private change(to: (t: Thread) => Partial<Thread> | undefined) { this.threads = this.threads.map((t) => { const patch = to(t); return patch ? { ...t, ...patch } : t }) }
  private piece(thread: string, patch: Partial<PlanPiece>) {
    this.plan = { ...this.plan, pieces: this.plan.pieces.map((p) => (p.thread === thread && p.state === "going" ? { ...p, ...patch } : p)) }
    const over = new Map(this.plan.pieces.map((p) => [p.id, p]))
    this.plan.pieces = this.plan.pieces.map((p) => { const stuck = p.state === "waiting" && p.after.map((id) => over.get(id)!).find((q) => q.state === "stopped" || q.state === "failed"); return stuck ? { ...p, state: "blocked", reason: stuck.title + " was stopped" } : p })
  }
  /** Puts an agent on its steps, some of them behind it already. */
  private begin(id: string, job: Omit<Job, "at" | "next">, wait: number, skip = 0) {
    for (const step of job.steps.slice(0, skip)) this.log.set(id, [...(this.log.get(id) ?? []), { id: "l" + ++this.n, at: clock() - MIN, kind: "steps", agent: "", label: step[1], items: [this.did(step)] }])
    this.goes(id, job.steps[skip])
    this.jobs.set(id, { ...job, at: skip, next: clock() + (wait + job.every) * PACE })
    this.change((t) => (t.id === id ? { step: job.steps[skip][0] } : undefined))
  }
  private tick = () => {
    const now = clock()
    let moved = false
    for (const [id, job] of [...this.jobs]) {
      if (now < job.next) continue
      moved = true
      const step = job.steps[job.at], output = step[3], done = this.did(step)
      if (!this.went(id, ({ going, ...was }) => ({ ...was, text: done.text, exit: done.exit, ms: now - going! }))) this.add(id, { kind: "steps", agent: "", label: step[1], items: [done] })
      this.goes(id, job.steps[++job.at])
      job.next = now + job.every * PACE * (0.7 + ((job.at * 37) % 10) / 14)
      const last = job.at >= job.steps.length
      this.change((t) => {
        if (t.id !== id) return
        const own = /^\+(\d+) −(\d+)$/.exec(output ?? "")
        return {
          at: now, spent: { tokens: t.spent!.tokens + 900 + ((job.at * 733) % 2600), runs: 1, reported: 1 },
          ...(own && { added: (t.added ?? 0) + Number(own[1]), removed: (t.removed ?? 0) + Number(own[2]) }),
          ...(job.opens === job.at && { pull: job.pull, added: t.added ?? 24, removed: t.removed ?? 9 }),
          ...(last ? { state: "done", step: job.ends, run: undefined, ...(t.pull && { pull: { ...t.pull, checks: [{ name: "Checks", state: "pass" }] } }) } : { step: job.steps[job.at][0] }),
        }
      })
      if (!last) continue
      this.jobs.delete(id)
      this.piece(id, { state: "done" })
      const [next, ...held] = this.threads.find((t) => t.id === id)?.held ?? []
      if (next) {
        this.change((t) => (t.id === id ? { held: held.length ? held : undefined, state: "running", run: next.run, step: "Reading what you asked" } : undefined))
        this.begin(id, { steps: [["Reading what you asked", "Read", "what you asked", ""]], every: 4, ends: "Did what you asked next" }, 1)
      }
      if (job.tells) this.add("lead", { kind: "say", agent: "remy", text: job.tells })
      this.follow(now)
    }
    if (moved) this.tell()
  }
  /** Starts what was waiting for the work that just ended. */
  private follow(now: number) {
    const done = new Set(this.plan.pieces.filter((p) => p.state === "done").map((p) => p.id))
    for (const piece of this.plan.pieces) if (piece.state === "waiting" && piece.after.every((id) => done.has(id))) {
      const id = "t" + piece.id.slice(1)
      this.threads = [...this.threads, { id, title: piece.title, agent: piece.agent, project: "remy", state: "running", at: now, started_at: now, run: "run-" + id, spent: { tokens: 0, runs: 1, reported: 1 }, runner: "MacBook Pro", runner_id: "dev_mac" }]
      this.plan = { ...this.plan, pieces: this.plan.pieces.map((p) => (p === piece ? { ...p, state: "going", thread: id } : p)) }
      this.log.set(id, [{ id: "l" + ++this.n, at: now, kind: "you", text: piece.title + "." }])
      this.begin(id, jobs[piece.agent], 1)
    }
    const next = this.threads.find((t) => t.state === "queued")
    if (next && this.threads.filter((t) => t.parent === "words" && t.state === "running").length < 28) {
      const n = Number(next.id.slice(1))
      this.change((t) => (t === next ? { state: "running", started_at: now, at: now, run: "run-" + t.id, spent: { tokens: 0, runs: 1, reported: 1 } } : undefined))
      this.begin(next.id, { steps: words(n), every: 5 + (n % 4), ends: "All 214 lines fit" }, 1)
    }
    if (this.plan.pieces.every((p) => p.state === "done")) this.change((t) => (t.id === "lead" ? { state: "done", at: now, run: undefined } : undefined))
    if (this.threads.every((t) => t.parent !== "words" || !live(t.state))) this.change((t) => (t.id === "words" && live(t.state) ? { state: "done", at: now, run: undefined } : undefined))
  }
}
