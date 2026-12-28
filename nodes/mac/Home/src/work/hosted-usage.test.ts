import { expect, it } from "vitest"
import type { CoreEvent, Run, Thread } from "../../../../../brain/src/core-contract"
import { Copy } from "./copy"
import { entries } from "./from-core"

const log = "thr_personal"
const thread: Thread = { id: log, title: "Weekend plans", agent: "remy", state: "done", active: 0, last_at: 12, created_at: 1, updated_at: 12, revision: 12 }
const run: Run = { id: "run_plans", title: "Weekend plans", thread: log, agent: "remy", runner: "brain", sent: true, state: "done", access: "read", root: "run_plans", depth: 0, created_at: 1, updated_at: 8, revision: 8, started_at: 2, ended_at: 8,
  usage: { input: 6250, cached: 1400, output: 303, cents: 0.384 } }
const say = (seq: number, text: string, id = run.id): CoreEvent => ({ log, seq, at: seq, run: id, body: { type: "message", from: "agent", agent: "remy", text } })
const end = (seq: number, id = run.id): CoreEvent => ({ log, seq, at: seq, run: id, body: { type: "run", state: "done" } })
const lines = [
  say(3, "I’ll check the options."),
  { log, seq: 4, at: 4, run: run.id, body: { type: "step", step: "options", title: "Checked the options", state: "done" } } satisfies CoreEvent,
  say(5, "Here’s what’s open."),
  say(6, "An unrelated answer.", "run_other"),
  end(8),
]

function receipts(events: CoreEvent[], runs = [run], chat = thread) {
  const copy = new Copy()
  copy.apply([{ kind: "thread", object: chat }, ...runs.map((object) => ({ kind: "run" as const, object }))])
  return entries(events, "remy", copy, [["run_live", { log, at: 13, text: "Work still going" }]])
    .flatMap((entry) => entry.kind === "say" && entry.hostedUsage ? [{ text: entry.text, usage: entry.hostedUsage }] : [])
}

it("puts a hosted run’s existing total on its last saved reply just once, not under another run or live text", () => {
  const other: Run = { ...run, id: "run_other", root: "run_other", usage: { input: 0, output: 0, cents: 0 } }
  const expected = [{ text: "Here’s what’s open.", usage: run.usage }]
  expect(receipts(lines, [run, other])).toEqual(expected)
  expect(receipts([...lines, end(9), end(10, other.id)], [run, other])).toEqual([
    ...expected, { text: "An unrelated answer.", usage: other.usage },
  ])
  expect(receipts(lines.slice(2))).toEqual(expected)
  expect(receipts(lines.slice(-1))).toEqual([])
})

it("doesn’t borrow data when the reply, completion, scope or recorded run is missing or disagrees", () => {
  expect(receipts(lines.slice(0, -1))).toEqual([])
  expect(receipts(lines, [])).toEqual([])
  for (const fields of [
    { state: "running" }, { state: "failed" }, { state: "stopped", cut: true }, { lost: true }, { sent: undefined },
    { thread: "thr_other" }, { runner: "mac" }, { agent: "bot" }, { scheduled: true }, { root: "run_parent", parent: "run_parent" },
    { usage: undefined }, { usage: { input: 80, output: 10, cents: 0, session: "conversation" } },
  ] satisfies Partial<Run>[]) expect(receipts(lines, [{ ...run, ...fields }])).toEqual([])
  for (const fields of [
    { project: "project" }, { plan: "plan" }, { agent: "bot" }, { issue: "issue" },
    { about: { kind: "mail", id: "mail", label: "Mail" } }, { source: { app: "import", id: "old" } },
  ] satisfies Partial<Thread>[]) expect(receipts(lines, [run], { ...thread, ...fields })).toEqual([])
  const call = "thr_call_test"
  expect(receipts(lines.map((line) => ({ ...line, log: call })), [{ ...run, thread: call }], { ...thread, id: call })).toEqual([])
})
