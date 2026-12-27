// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, expect, it } from "vitest"
import type { Run } from "../../../../../../../brain/src/core-contract"
import { spent, thread } from "@/work/from-core"
import type { Thread } from "@/work/model"
import { Usage } from "./usage"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let root: Root
afterEach(() => { act(() => root.unmount()); document.body.innerHTML = "" })

const task = (id: string, runs?: Run[]): Thread => ({ id, title: id, agent: "bot", at: 1, spent: runs && spent(runs) })
const run = (id: string, usage?: Run["usage"]): Run => ({
  id, usage, runner: "dev_mac", thread: "lead", agent: "bot", title: id, depth: 0, root: id, access: "read",
  state: "done", revision: 1, started_at: 1, created_at: 1, updated_at: 2,
})
const show = (threads: Thread[]) => act(async () => { root.render(<Usage threads={threads} />) })
async function open(threads: Thread[]) {
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await show(threads)
  const trigger = document.querySelector("button")!
  await act(async () => trigger.click())
  const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-label="Token usage"]')!
  expect(trigger.getAttribute("aria-expanded")).toBe("true")
  return { trigger, dialog }
}

it("keeps counting, missing reports and measured zeros distinct as the receipt updates", async () => {
  const { trigger, dialog } = await open([task("Review")])
  expect(dialog.textContent).toContain("Counting tokens")
  await show([task("Review", [])])
  expect(dialog.textContent).toContain("No runs started")
  await show([task("Review", [run("old", { input: 90, output: 10 })])])
  expect(dialog.textContent).toContain("0 of 1 run reported")
  expect(dialog.textContent).toContain("No token count reported")
  expect(dialog.querySelector("dl")).toBeNull()
  await show([task("Review", [run("new", { input: 0, output: 0, cached: 0, session: "talk" })])])
  expect(trigger.textContent).toBe("0 tokens")
  expect(dialog.textContent).toContain("1 of 1 run reported")
  expect([...dialog.querySelectorAll("dd")].map((d) => d.textContent)).toEqual(["0", "0", "0"])
  expect(dialog.textContent).toContain("billed separately")
})

it("counts a retried conversation once beside its helper and marks partial coverage", async () => {
  const lead = task("Review the proposed changes", [
    run("first", { input: 100, cached: 60, output: 20, session: "talk" }),
    run("retry", { input: 150, cached: 80, output: 40, session: "talk" }),
    run("repeat", { input: 150, cached: 80, output: 40, session: "talk" }),
  ])
  const title = "ローカライズを確認 — checkout-and-internationalization-regression-tests"
  const helper = task(title, [{ ...run("helper"), thread: "helper", state: "running" }])
  const { trigger, dialog } = await open([lead, helper])
  expect(trigger.textContent).toBe("190+ tokens")
  expect(dialog.textContent).toContain("3 of 4 runs reported")
  expect(dialog.textContent).toContain("partial")
  expect(dialog.textContent).toContain(title)
  await show([lead, { ...helper, spent: spent([{ ...run("helper", { input: 60, output: 10, session: "other" }), thread: "helper" }]) }])
  expect(trigger.textContent).toBe("260 tokens")
  expect(dialog.textContent).toContain("4 of 4 runs reported")
  const rows = [...dialog.querySelectorAll("details")]
  expect(rows.map((row) => [...row.querySelectorAll("dd")].map((d) => d.textContent))).toEqual([
    ["150", "80", "40", "190"], ["60", "Not reported", "10", "70"],
  ])
  expect(dialog.textContent).not.toContain("talk")
})

const projected = (id: string, runs: Run[], whole = true) => thread({
  id, title: id, agent: "bot", project: "project", model: "current-preference",
  state: "done", active: 0, last_at: 2, revision: 1, created_at: 1, updated_at: 2,
}, runs, [], new Map(), { get: () => undefined }, false, whole)

it("labels cumulative reports, retries and a separate helper without exposing session IDs or mistaking preferences for evidence", async () => {
  const session = "private-session"
  const retry = { ...run("retry", { input: 190, output: 60, session }), started_at: 2 }
  const lead = projected("Review", [
    { ...run("first", { input: 210, output: 10, session }), state: "stopped" },
    retry,
    { ...retry, id: "repeat", started_at: 3, usage: { ...retry.usage!, cached: 80 } },
    { ...run("merge"), merge: "https://example.test/pull/1" },
    { ...run("waiting"), started_at: undefined, state: "queued" },
  ])
  const helper = projected("Check labels", [
    { ...run("helper", { input: 60, output: 10, cents: 0.125 }), thread: "Check labels", runner: "brain", parent: "retry", depth: 1 },
    { ...run("missing"), thread: "Check labels", runner: "brain", parent: "retry", depth: 1, started_at: 4, state: "failed" },
  ])
  const { trigger, dialog } = await open([lead, helper])
  expect(trigger.textContent).toBe("320+ tokens")
  expect(dialog.textContent).toContain("4 of 5 runs reported")
  const [review, labels] = [...dialog.querySelectorAll("details")]
  const attempts = [...review.querySelectorAll("li")].map((row) => row.textContent)
  expect(attempts).toHaveLength(3)
  expect(attempts[0]).toContain("Attempt 3 · Done · Computer")
  expect(attempts[0]).toContain("Conversation 1 total · 250 tokens")
  expect(attempts[0]).toContain("190 in · 60 out · 80 cached")
  expect(attempts[0]).toContain("Counted once")
  expect(attempts[1]).toContain("Conversation 1 total · 250 tokens")
  expect(attempts[1]).toContain("Not added again")
  expect(attempts[2]).toContain("Attempt 1 · Stopped")
  expect(attempts[2]).toContain("Conversation 1 total · 220 tokens")
  expect(attempts[2]).toContain("Not added again")
  expect(labels.textContent).toContain("Helper · Attempt 2 · Failed")
  expect(labels.textContent).toContain("Not reported")
  expect(labels.textContent).toContain("Helper · Attempt 1 · Done · Remy server")
  expect(labels.textContent).toContain("This attempt · 70 tokens")
  expect(labels.textContent).toContain(`Estimated cost: ${(0.125).toLocaleString()}¢`)
  expect(dialog.textContent).not.toContain(session)
  expect(dialog.textContent).not.toContain("current-preference")
})

it("waits for history and shows unavailable measurements without prices or guessed deltas", async () => {
  const runs: Run[] = [
    run("legacy", { input: 300, output: 50, cents: 5 }),
    { ...run("silent", { input: 0, output: 0, cents: 0 }), runner: "brain" },
    run("measured", { input: 0, output: 0, session: "one", cents: 0 }),
    run("second", { input: 30, output: 1, session: "two" }),
    run("again", { input: 20, output: 2, session: "two" }),
  ]
  const { trigger, dialog } = await open([projected("Release notes", runs, false)])
  expect(dialog.querySelector("li")).toBeNull()
  await show([projected("Release notes", runs)])
  expect(dialog.textContent).toContain("Release notes")
  expect(trigger.textContent).toBe("31+ tokens")
  expect(dialog.textContent).toContain("Partial token count")
  expect(dialog.querySelectorAll("li")).toHaveLength(4)
  expect(dialog.textContent).toContain("Conversation 1 total · 0 tokens")
  expect(dialog.textContent).toContain("Conversation 2 total · 31 tokens")
  expect(dialog.textContent).toContain("Conversation 2 total · 22 tokens")
  expect(dialog.textContent).toContain("Not reported")
  await act(async () => dialog.querySelector("button")!.click())
  expect(dialog.querySelectorAll("li")).toHaveLength(5)
  expect(dialog.textContent).toContain("Unavailable · Conversation unknown")
  expect(dialog.textContent).not.toMatch(/Estimated cost|free|350 tokens/i)
})

it("shows a search estimate independently of missing token counters", async () => {
  const search = { ...run("search", { input: 0, output: 0, cached: 0, cents: 1 }), runner: "brain" }
  const { trigger, dialog } = await open([projected("Compare options", [search])])
  expect(trigger.textContent).toBe("Usage")
  expect(dialog.textContent).toContain("0 of 1 run reported")
  expect(dialog.textContent).toContain("No token count reported")
  expect(dialog.querySelector("li")?.textContent).toContain("Estimated cost: 1¢")
  expect(dialog.textContent).not.toMatch(/0 tokens|free/i)
  expect(dialog.textContent).toContain("Estimates aren’t bills")
})

it("does not ask for a canceled approval while waiting for a helper to stop", async () => {
  const helper: Run = { ...run("helper"), parent: "lead", depth: 1, state: "needs_you", sent: true }
  const { dialog } = await open([projected("Check labels", [helper])])
  const status = () => dialog.querySelector("li")?.textContent
  expect(status()).toContain("Helper · Attempt 1 · Needs you")
  await show([projected("Check labels", [{ ...helper, lost: true }])])
  expect(status()).toContain("Offline")
  expect(status()).not.toContain("Needs you")
  await show([projected("Check labels", [{ ...helper, stopping: true, lost: true }])])
  expect(status()).toContain("Stopping · Computer offline")
  expect(status()).not.toContain("Needs you")
  await show([projected("Check labels", [{ ...helper, stopping: true }])])
  expect(status()).toContain("Stopping · Computer")
  expect(status()).not.toContain("Needs you")
  await show([projected("Check labels", [{ ...helper, state: "stopped" }])])
  expect(status()).toContain("Stopped")
})
