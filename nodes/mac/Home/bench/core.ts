import type { Inbound } from "@/bridge/types"
import type { CoreChange, CoreEvent, CoreInbound, CoreObjects, CoreOutbound, Run, Thread } from "../../../../brain/src/core-contract"

/**
 * The benchmark's stand-in for the brain's shared core, which turns the new app on: three projects with many bots at
 * work, answered from memory. It keeps no commands; `tick` and `write` move the work on the way runners do.
 */
const MIN = 60_000
const titles = ["Fix the login redirect on slow networks", "Add a retry to the calendar sync", "Write the release notes for 0.3", "Move the settings page to the new form", "Find why the export is empty on Windows", "Make the search find attachments", "Tidy the onboarding copy", "Speed up the first paint of the inbox"]
const steps = ["Reading src/bridge/client.ts", "Running the tests", "Editing src/views/settings.tsx", "Searching for callers", "Checking types", "Writing a test for the empty case", "Looking at the last failure", "Committing the change"]

/** `goal`: one goal with so many agents at work on it is what moves, in place of the projects' own bots. */
export function benchCore(send: (message: Inbound) => void, goal = 0, working = goal ? 4 : 24) {
  const now = Date.now()
  let revision = 1
  const row = (id: string, ago: number) => ({ id, revision: ++revision, created_at: now - ago, updated_at: now - ago })
  const projects: CoreObjects["project"][] = ["Remy", "Site", "Tools"].map((name, i) => ({ ...row("prj_" + i, 90 * 24 * 60 * MIN), name, prefix: name.toUpperCase(), repos: [{ repo: "example/" + name.toLowerCase(), default_branch: "main" }], folders: [] }))
  const agents: CoreObjects["agent"][] = [
    { ...row("remy", 90 * 24 * 60 * MIN), kind: "remy", name: "Remy", avatar: 0, instructions: "", tools: "all", connections: "all" },
    ...Array.from({ length: 9 }, (_, i) => ({ ...row("agt_" + i, 60 * 24 * 60 * MIN), kind: "bot" as const, name: ["Fixer", "Tester", "Writer"][i % 3] + " " + (i + 1), avatar: i, instructions: "Work on the project.", tools: ["code" as const, "issues" as const], connections: [], project: "prj_" + (i % 3) })),
  ]
  const runners: CoreObjects["runner"][] = [
    { ...row("brain", 90 * 24 * 60 * MIN), kind: "brain", name: "Remy", engines: [], parallel: 8, online: true },
    { ...row("mac", 90 * 24 * 60 * MIN), kind: "mac", name: "MacBook", engines: ["claude"], parallel: 4, online: true, merges: true },
    { ...row("rnr_pc", 30 * 24 * 60 * MIN), kind: "pc", name: "Workstation", engines: ["claude"], parallel: 24, online: true, merges: true },
  ]
  const threads: Thread[] = [], runs: Run[] = [], results: CoreObjects["result"][] = []
  for (let i = 0; i < 180; i++) {
    const live = i < working, chat = i >= 160, ago = (live ? 1 + i : 40 + i * 25) * MIN
    const agent = chat ? "remy" : "agt_" + (i % 9), project = chat ? undefined : "prj_" + (i % 3)
    const workspace = chat ? undefined : { runner: "rnr_pc", id: "run_" + i, repo: "example/remy", branch: "work/" + i, base: "main" }
    threads.push({ ...row("thr_" + i, ago), title: titles[i % titles.length] + " " + i, agent, project, workspace, runner: chat ? undefined : "rnr_pc", ...(live && i % 6 > 2 && { parent: "thr_" + (i - (i % 6)) }), state: live ? "running" : "done", active: live ? 1 : 0, last_at: now - ago })
    runs.push({ ...row("run_" + i, ago), thread: "thr_" + i, agent, title: titles[i % titles.length], state: live ? "running" : "done", runner: chat ? "brain" : "rnr_pc", root: "run_" + i, depth: 0, access: "write", ...(live && { sent: true as const }), started_at: now - ago, ...(!live && { ended_at: now - ago + 8 * MIN }), usage: { input: 90_000 + i * 700, output: 4_000 + i * 90, session: "s" + i }, ...(live && i % 6 > 2 && { parent: "run_" + (i - (i % 6)) }) })
    if (!chat) results.push({ ...row("res_" + i, ago), kind: "diff", title: "Changes", run: "run_" + i, thread: "thr_" + i, full: true, stats: { files: 4, added: 120 + i, removed: 30 } })
    if (!chat && i % 2) results.push({ ...row("pul_" + i, ago), kind: "pull_request", title: titles[i % titles.length], url: "https://github.com/example/remy/pull/" + (100 + i), run: "run_" + i, thread: "thr_" + i, pull_request: { state: live || i % 4 === 1 ? "open" : "merged", checks: "passing" } })
  }
  const first = goal ? threads.length + 1 : 0
  for (let i = threads.length, lead = i; goal && i <= lead + goal; i++) {
    const own = i > lead, agent = own ? "agt_" + (i % 9) : "remy", ago = 20 * MIN - i
    threads.push({ ...row("thr_" + i, ago), title: own ? titles[i % titles.length] + " " + i : "Get everything ready for the release", agent, project: "prj_0", workspace: { runner: "rnr_pc", id: "run_" + i, repo: "example/remy", branch: "work/" + i, base: "main" }, runner: "rnr_pc", ...(own && { parent: "thr_" + lead }), state: "running", active: 1, last_at: now - ago })
    runs.push({ ...row("run_" + i, ago), thread: "thr_" + i, agent, title: threads[i].title, state: "running", runner: "rnr_pc", root: "run_" + lead, depth: own ? 1 : 0, access: "write", sent: true, started_at: now - ago, usage: { input: 90_000 + i * 700, output: 4_000 + i * 90, session: "s" + i }, ...(own && { parent: "run_" + lead }) })
  }
  const issues: CoreObjects["issue"][] = Array.from({ length: 140 }, (_, i) => ({ ...row("REMY-" + (i + 1), i * 50 * MIN), title: titles[i % titles.length], excerpt: "What to do, and how to know it is done.", body_at: now, state: (["todo", "in_progress", "in_review", "backlog", "done"] as const)[i % 5], priority: (["none", "low", "medium", "high", "urgent"] as const)[i % 5], labels: i % 3 ? ["app"] : [], project: "prj_" + (i % 3), blocked_by: [], ready: i % 5 === 0, links: [] }))
  const requests: CoreObjects["request"][] = Array.from({ length: 3 }, (_, i) => ({ ...row("req_" + i, i * MIN), kind: "approval", title: "Merge the change to the login page", details: [{ label: "Pull request", value: "#" + (101 + i) }], yes: "Merge", state: "open", run: "run_" + i, thread: "thr_" + i, agent: "agt_" + i }))
  const all = { project: projects, agent: agents, runner: runners, thread: threads, run: runs, result: results, issue: issues, request: requests, instruction: [] as CoreObjects["instruction"][] }
  const change = (kind: keyof typeof all, object: { id: string }) => ({ kind, object }) as unknown as CoreChange
  const logs = new Map<string, CoreEvent[]>()
  const log = (id: string) => {
    let events = logs.get(id)
    if (!events) {
      const bodies: CoreEvent["body"][] = Array.from({ length: 30 }, (_, i) => [
        { type: "message" as const, from: "me" as const, text: "Can you check the " + titles[i % titles.length].toLowerCase() + "?" },
        { type: "step" as const, step: "s" + i, title: steps[i % steps.length], state: "done" as const },
        { type: "message" as const, from: "agent" as const, text: "Done. I changed **two files** and the tests pass.\n\n- `client.ts` now retries once\n- The empty case has a test" },
      ]).flat()
      logs.set(id, events = bodies.map((body, i) => ({ log: id, seq: i + 1, at: now - (100 - i) * MIN, body })))
    }
    return events
  }
  const push = (message: CoreOutbound) => send(message as unknown as Inbound)
  const reply = (id: string, more: object = {}) => push({ type: "core", id, revision, ...more })
  const receive = (message: CoreInbound) => {
    if (message.type !== "core.get") return reply(message.id)
    const { query } = message
    if (query.op === "open") return reply(message.id, { changes: (["project", "agent", "runner", "thread", "run", "issue", "request"] as const).flatMap((kind) => all[kind].map((o) => change(kind, o))) })
    if (query.op === "list") return reply(message.id, { changes: all[query.kind].filter((o) => !query.thread || (o as { thread?: string }).thread === query.thread).map((o) => change(query.kind, o)) })
    if (query.op === "read") return reply(message.id, { changes: [], events: query.id.startsWith("thr_") ? log(query.id) : [], body: "What to do, and how to know it is done." })
    if (query.op === "events") return reply(message.id, { events: log(query.log).filter((e) => e.seq > (query.after ?? 0)) })
    reply(message.id, { changes: [] })
  }
  let n = 0
  return {
    receive,
    working,
    /** One working bot says what it does now. Every fifth time its run and thread also move, as they do when it writes something down. */
    tick() {
      const all = goal || working, i = first + ++n % all
      // Something new from each of them every time round.
      push({ type: "core.live", log: "thr_" + i, run: "run_" + i, step: steps[(n + Math.floor(n / all)) % steps.length] })
      if (n % 5) return
      const at = Date.now()
      runs[i] = { ...runs[i], revision: ++revision, updated_at: at, usage: { ...runs[i].usage!, output: runs[i].usage!.output + 50 } }
      threads[i] = { ...threads[i], revision: ++revision, updated_at: at, last_at: at }
      push({ type: "core.changed", revision, changes: [change("run", runs[i]), change("thread", threads[i])], events: [] })
    },
    /** Remy starts on the newest chat, and then writes there. */
    begin(id = "thr_160") {
      const i = Number(id.slice(4))
      runs[i] = { ...runs[i], revision: ++revision, state: "running", ended_at: undefined, updated_at: Date.now() }
      threads[i] = { ...threads[i], revision: ++revision, state: "running", active: 1, updated_at: Date.now() }
      push({ type: "core.changed", revision, changes: [change("run", runs[i]), change("thread", threads[i])], events: [] })
    },
    write(text: string, id = "thr_160") { push({ type: "core.live", log: id, run: "run_" + id.slice(4), text }) },
  }
}
