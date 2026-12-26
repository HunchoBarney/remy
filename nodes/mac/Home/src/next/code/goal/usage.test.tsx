// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, expect, it } from "vitest"
import type { Run } from "../../../../../../../brain/src/core-contract"
import { spent } from "@/work/from-core"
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
