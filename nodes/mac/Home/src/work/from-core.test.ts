import { expect, it } from "vitest"
import type { Result, ReviewView, Run, Thread } from "../../../../../brain/src/core-contract"
import { hasTime, taskDeadline } from "@/lib/format"
import { lastScheduledRuns, spent, task as toDo, thread } from "./from-core"

const task: Thread = { id: "helper", parent: "lead", agent: "scout", title: "Check the release", state: "done", active: 0, last_at: 2, revision: 1, created_at: 1, updated_at: 2 }
const original: Run = { id: "first", thread: task.id, agent: task.agent, title: task.title, parent: "lead-run", root: "lead-run", depth: 1, access: "read", runner: "brain", state: "done", revision: 2, created_at: 1, updated_at: 5, usage: { input: 150, cached: 80, output: 40 } }
const followUp: Run = { ...original, id: "second", root: "second", parent: undefined, depth: 0, created_at: 3, updated_at: 4, usage: undefined }
const project = (...runs: Run[]) => thread(task, runs, [], new Map(), { get: () => undefined }, false, true)

it("shows only the latest started Mac attempt’s test evidence for the workspace", () => {
  const revision = "1".repeat(40), pass = `Configured test passed (exit 0) on ${revision}.`
  const first = { ...original, runner: "dev_mac", started_at: 1, test_pass: revision }
  const proof = new Map<string, ReviewView>([[first.id, [first.runner, pass]]])
  const next = { ...followUp, runner: first.runner }
  const onMac = { ...task, workspace: { id: first.id, runner: first.runner } }
  const at = (runs: Run[], runnerOnline = true, offline = false, reviews?: Map<string, ReviewView>) => thread(onMac, runs, [], new Map(), {
    get: (kind, id) => (kind === "run" ? runs.find((r) => r.id === id) : kind === "runner" && id === first.runner ? { online: runnerOnline } : undefined) as never,
  }, false, true, undefined, offline, reviews)
  const show = (...runs: Run[]) => at(runs, true, false, proof)
  expect(show(first, { ...next, state: "queued" }).verification).toBe(pass)
  expect(show(first, { ...next, started_at: 3 }).verification).toBe("Earlier test result superseded.")
  const failed = "Tests failed (exit 7) on " + "1".repeat(40) + "."
  expect(show(first, { ...next, started_at: 3, verification: failed }).verification).toBe(failed)
  const offline = "Checkout evidence unavailable. Tests not verified."
  expect(at([first], false, false, proof).verification).toBe(offline)
  expect(at([first], true, true, proof).verification).toBe(offline)
  expect(at([first]).verification).toBe(offline)
  expect(at([first], true, false, new Map([[first.id, ["another_mac", pass]]])).verification).toBe(offline)
  expect(at([{ ...first, test_pass: undefined, verification: pass }]).verification).toBe(offline)
  expect(at([{ ...first, test_pass: undefined, verification: failed }], false)).toMatchObject({ state: "done", verification: failed })
})

it("uses recorded start and end times of scheduled runs, not thread activity or requests", () => {
  const finished: Run = { ...followUp, scheduled: true, started_at: 4, ended_at: 12 }
  const failed: Run = { ...finished, id: "later-end", state: "failed", started_at: 2, ended_at: 14 }
  const stopped: Run = { ...finished, id: "another-bot", agent: "atlas", state: "stopped", ended_at: 15 }
  expect(lastScheduledRuns([
    finished, failed, stopped,
    { ...finished, id: "helper", parent: "second", ended_at: 20 },
    { ...finished, id: "manual", scheduled: undefined, ended_at: 21 },
    { ...finished, id: "unstarted", state: "failed", started_at: undefined, ended_at: 22 },
    { ...finished, id: "pending", state: "needs_you", started_at: undefined, ended_at: undefined },
    { ...finished, id: "merging", merge: "https://example.com/pull/1", ended_at: 23 },
    { ...finished, id: "no-end", ended_at: undefined },
  ])).toEqual({ scout: { at: 14, state: "failed" }, atlas: { at: 15, state: "stopped" } })
})

it("keeps a separately resumed helper outside the original stop group even after it finishes", () => {
  expect(project(original)).toMatchObject({ detached: false, spent: { tokens: 190, runs: 1, reported: 1 } })
  expect(project(original, followUp)).toMatchObject({ detached: true, spent: { tokens: 190, runs: 1, reported: 1 } })
})

it("says how the work went, and nothing of words he took back before they were read", () => {
  const work: Run = { ...original, started_at: 1, reason: "All links work" }, back: Run = { ...followUp, state: "stopped", reason: "Stopped before it started.", updated_at: 9 }
  expect(project(work, back)).toMatchObject({ state: "done", step: "All links work", detached: false })
  expect(project({ ...work, reason: undefined }, back).step).toBeUndefined()
  expect(project({ ...work, state: "failed", reason: "The site is down" }, back).step).toBe("The site is down")
  expect(project({ ...back, parent: "lead-run" }).step).toBe("Stopped before it started.")
})

it("keeps a helper with its lead while words of his wait for the work it does there", () => {
  const going: Run = { ...original, state: "running", sent: true }, waits: Run = { ...followUp, state: "queued", updated_at: 9 }
  expect(project(going, waits)).toMatchObject({ detached: false, run: "first", looking: true, held: [{ run: "second" }] })
  expect(project({ ...going, access: "write" }, waits).looking).toBe(false)
  expect(project({ ...original, state: "queued" }, waits).detached).toBe(false)
  expect(project(original, waits)).toMatchObject({ detached: true })
  expect(project(original, waits)).not.toHaveProperty("looking")
})

const used = (id: string, input: number, output: number, session?: string): Run => ({ ...original, id, started_at: 1, usage: { input, output, cached: input / 2, session } })

it("adds up a task's runs, and only the highest total of those that went on in one conversation", () => {
  expect(spent([used("a", 100, 20), used("b", 300, 40)])).toEqual({ tokens: 460, runs: 2, reported: 2, breakdown: { input: 400, output: 60, cached: 200 } })
  expect(spent([used("a", 100, 20, "talk"), used("b", 300, 40, "talk"), used("c", 10, 5, "other")])).toEqual({ tokens: 355, runs: 3, reported: 3, breakdown: { input: 310, output: 45, cached: 155 } })
  // The first run's last report came after the next one's, and a run that ended at once only repeated what was there.
  expect(spent([used("b", 300, 40, "talk"), used("a", 120, 20, "talk"), used("c", 300, 40, "talk")])).toEqual({ tokens: 340, runs: 3, reported: 3, breakdown: { input: 300, output: 40, cached: 150 } })
})

it("says which runs reported nothing, and leaves out those that never started", () => {
  const silent = { ...used("b", 0, 0), usage: undefined }
  expect(spent([used("a", 100, 20), silent, { ...used("c", 0, 0) }])).toEqual({ tokens: 120, runs: 3, reported: 1, breakdown: { input: 100, output: 20, cached: 50 } })
  expect(spent([{ ...silent, started_at: undefined, state: "queued" }])).toEqual({ tokens: 0, runs: 0, reported: 0 })
  expect(thread(task, [used("a", 100, 20)], [], new Map(), { get: () => undefined }, false, false).spent).toBeUndefined()
})

it("leaves out what a computer reported without naming the conversation, because earlier runs may be in it", () => {
  const pc = (run: Run) => ({ ...run, runner: "dev_pc" })
  expect(spent([pc(used("a", 20, 10)), pc(used("b", 30, 15, "talk"))])).toEqual({ tokens: 45, runs: 2, reported: 1, breakdown: { input: 30, output: 15, cached: 15 } })
  expect(spent([pc(used("a", 20, 10)), pc(used("b", 30, 15))])).toEqual({ tokens: 0, runs: 2, reported: 0 })
})

it("takes the breakdown from one whole snapshot, even after a retry, and keeps missing cache unknown", () => {
  const old = { ...used("first", 210, 10, "talk"), state: "stopped" as const }
  const retry = { ...used("next", 190, 60, "talk"), usage: { input: 190, output: 60, session: "talk" } }
  const repeated = { ...retry, id: "again" }
  const separate = used("talk", 20, 10)
  for (const runs of [[old, retry, repeated, separate], [repeated, separate, retry, old]]) {
    expect(spent(runs)).toEqual({ tokens: 280, runs: 4, reported: 4, breakdown: { input: 210, output: 70 } })
  }
})

it("distinguishes a computer's reported zero from an old report, a silent run and the brain's placeholder", () => {
  const zero = { ...used("a", 0, 0, "talk"), runner: "dev_pc" }
  const legacy = { ...used("b", 50, 10), runner: "dev_pc" }
  const running = { ...used("c", 0, 0), state: "running" as const, usage: undefined }
  expect(spent([zero, legacy, running, used("d", 0, 0)])).toEqual({
    tokens: 0, runs: 4, reported: 1, breakdown: { input: 0, output: 0, cached: 0 },
  })
})

it("names the work a message reaches now, not what starts after it or what is stopping", () => {
  const going: Run = { ...original, id: "going", state: "running", sent: true }
  const next: Run = { ...original, id: "next", state: "queued", created_at: 0 }
  expect(project(going, next).run).toBe("going")
  const helper: Run = { ...going, id: "helper", created_at: 2 }
  expect(project(helper, going).run).toBe("helper")
  expect(project(going, helper).run).toBe("helper")
  expect(project({ ...going, stopping: true }).run).toBeUndefined()
  expect(project(next).run).toBeUndefined()
  expect(project(original).run).toBeUndefined()
})

it("starts its clock only once it has started, and says when its computer is offline", () => {
  const waits: Run = { ...original, id: "waits", state: "queued" }
  expect(thread({ ...task, state: "queued" }, [waits], [], new Map(), { get: () => undefined }, false, true, new Set(["waits"]))).toMatchObject({ state: "needs_you", started_at: undefined })
  expect(project({ ...original, state: "running", started_at: 3, lost: true })).toMatchObject({ started_at: 3, lost: true })
})

const holding = (...runs: Run[]) => ({ get: (_: string, id?: string) => runs.find((run) => run.id === id) as never })

it("shows the changes of the latest run that has any, also when an earlier one's arrive after them", () => {
  const diff = (run: string, updated_at: number, added: number): Result => ({ id: run + ":changes", run, thread: task.id, kind: "diff", title: "1 file changed · Not tested", stats: { files: 1, added, removed: 0 }, full: true, revision: updated_at, created_at: updated_at, updated_at })
  const shown = (...results: Result[]) => thread(task, [original, followUp], results, new Map(), holding(original, followUp), false, true)
  expect(shown(diff("second", 6, 20), diff("first", 9, 3))).toMatchObject({ added: 20, diff: { revision: 6, full: true, title: "1 file changed · Not tested" } })
  expect(shown(diff("first", 9, 3))).toMatchObject({ added: 3 })
})

it("shows changes only once it is known that they are where the task works now", () => {
  const at = (id: string, runner: string, created_at: number): Run => ({ ...original, id, runner, created_at })
  const diff = (run: string): Result => ({ id: run + ":changes", run, thread: task.id, kind: "diff", title: run, full: true, revision: 1, created_at: 1, updated_at: 1 })
  const a = at("a", "dev_mac", 1), b = at("b", "dev_pc", 2), next = at("next", "dev_pc", 3)
  const shown = (id: string, runner: string, results: Result[], ...runs: Run[]) => thread({ ...task, workspace: { runner, id } }, runs, results, new Map(), holding(...runs), false, false).diff?.title

  // It moved from A to B, where nothing has changed yet.
  expect(shown("b", "dev_pc", [diff("a")], a, b)).toBeUndefined()
  expect(shown("b", "dev_pc", [diff("a")], b)).toBeUndefined()
  expect(shown("b", "dev_pc", [diff("a")], a)).toBeUndefined()
  expect(shown("b", "dev_pc", [diff("a")])).toBeUndefined()
  // It came back to the first computer, in another folder there.
  const back = at("back", "dev_mac", 4)
  expect(shown("back", "dev_mac", [diff("a")], a, back)).toBeUndefined()
  expect(shown("back", "dev_mac", [diff("a")], a)).toBeUndefined()

  // Where it works now hasn't been said yet.
  const unplaced = (runner: string | undefined, ...runs: Run[]) => thread({ ...task, workspace: undefined, runner }, runs, [diff("a")], new Map(), holding(...runs), false, false).diff?.title
  expect(unplaced("dev_pc", a)).toBeUndefined()
  expect(unplaced("dev_mac")).toBeUndefined()
  expect(unplaced("dev_mac", a)).toBe("a")

  // The run a workspace began with has its name. A later one there is known by both.
  expect(shown("b", "dev_pc", [diff("a"), diff("b")])).toBe("b")
  expect(shown("b", "dev_pc", [diff("a"), diff("b"), diff("next")], next)).toBe("b")
  expect(shown("b", "dev_pc", [diff("a"), diff("b"), diff("next")], b)).toBe("b")
  expect(shown("b", "dev_pc", [diff("a"), diff("b"), diff("next")], b, next)).toBe("next")
})

it("offers to merge a pull request only where its computer may, and says what stands in the way", () => {
  const url = "https://github.com/acme/notes-api/pull/7"
  const at: Thread = { ...task, parent: undefined, workspace: { runner: "dev_mac", id: "first" } }
  const mac = (more: object) => ({ get: (kind: string, id?: string) => (kind === "runner" && id === "dev_mac" ? { id, name: "MacBook", kind: "mac", online: true, merges: true, ...more } : undefined) as never })
  const pr = (state: "open" | "merged"): Result => ({ id: "first:pull", run: "first", thread: task.id, kind: "pull_request", title: "Notes", url, pull_request: { state }, revision: 1, created_at: 1, updated_at: 1 })
  const shown = (runs: Run[], { state = "open" as "open" | "merged", on = {}, of = {} } = {}) => thread({ ...at, ...of }, runs, [pr(state)], new Map(), mac(on), false, true)
  const work: Run = { ...original, runner: "dev_mac", parent: undefined, root: "first", depth: 0, started_at: 1, usage: { ...original.usage!, session: "talk" } }
  const merge = (state: Run["state"], reason?: string): Run => ({ ...work, id: "merge", root: "merge", agent: "remy", merge: url, sent: true, state, reason, started_at: 9, created_at: 9, updated_at: 9, usage: undefined })

  expect(shown([work]).merge).toEqual({ state: "ready" })
  expect(shown([work], { on: { online: false } }).merge).toEqual({ state: "offline" })
  expect(shown([{ ...work, state: "running" }]).merge).toEqual({ state: "busy" })
  expect(shown([work], { on: { merges: undefined } }).merge).toBeUndefined()
  expect(shown([work], { state: "merged" }).merge).toBeUndefined()
  expect(shown([work], { of: { read_only: true } }).merge).toBeUndefined()
  expect(shown([work], { of: { workspace: undefined } }).merge).toBeUndefined()

  // It is no work a message can reach, and counts as none.
  expect(shown([work, merge("running")], { of: { state: "running" } })).toMatchObject({ merge: { state: "asking" }, step: "Checking the pull request", spent: { tokens: 190, runs: 1, reported: 1 } })
  expect(shown([work, merge("running")]).run).toBeUndefined()
  expect(shown([work, merge("failed", "The check test has failed since, so nothing was merged.")])).toMatchObject({ merge: { state: "ready", why: "The check test has failed since, so nothing was merged." }, step: "The check test has failed since, so nothing was merged." })
  expect(shown([{ ...work, reason: "Its own end" }, merge("done")])).toMatchObject({ merge: { state: "ready" }, step: "Its own end" })
  const child = { ...work, parent: "lead-run", root: "lead-run", depth: 1 }
  expect(shown([child, merge("done")], { of: { parent: "lead" } }).detached).toBe(false)
})

it("keeps a task for a whole day on that day, with no time and not late until it is over", () => {
  const day = new Date(2026, 11, 23), due = toDo({ id: "a", list: "l", title: "Pay rent", due: day.getTime(), due_all_day: true }, []).due!
  expect(hasTime(due)).toBe(false)
  expect(new Date(due).toDateString()).toBe(day.toDateString())
  const late = (now: number) => taskDeadline(due, !hasTime(due), now)!.overdue
  expect([late(day.getTime() + 20 * 3_600_000), late(day.getTime() + 30 * 3_600_000)]).toEqual([false, true])
  expect(toDo({ id: "b", list: "l", title: "Call", due: day.getTime() + 1 }, []).due).toBe(day.getTime() + 1)
})

it("dates a pull request from the first run that reported it", () => {
  const url = "https://github.com/acme/notes/pull/12"
  const made = (id: string, at: number, link = url) => ({ id, kind: "pull_request", title: "Notes", url: link, created_at: at, updated_at: at }) as Result
  expect(thread(task, [original], [made("a", 110), made("b", 910), made("c", 5, url + "3")], new Map(), { get: () => undefined }, false, true).pull).toMatchObject({ number: 12, at: 110 })
})
