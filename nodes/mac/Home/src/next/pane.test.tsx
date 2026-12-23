// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, it } from "vitest"
import { MockWork } from "@/work/mock"
import type { Thread, Workspace } from "@/work/model"
import { WorkProvider, WorkStore } from "@/work/store"
import { WorkPane } from "./pane"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

it("keeps what it shows until newer changes are here, but not once the task works somewhere else", async () => {
  const source = new MockWork("live")
  const waiting: ((w: Workspace) => void)[] = []
  source.workspace = () => new Promise((resolve) => waiting.push(resolve))
  const store = new WorkStore(source), task = source.read().threads[0]
  const el = document.body.appendChild(document.createElement("div"))
  const root = createRoot(el)
  const show = (diff: Thread["diff"]) => act(async () => root.render(<WorkProvider store={store}><WorkPane thread={{ ...task, diff }} pane="changes" show={() => {}} close={() => {}} /></WorkProvider>))
  const answer = () => act(async () => waiting.at(-1)!({}))

  await show({ revision: 1, full: true, title: "Tests passed", workspace: "a" })
  await answer()
  expect(el.textContent).toContain("Tests passed")
  await show({ revision: 2, full: true, title: "Tests failed", workspace: "a" })
  expect(el.textContent).toContain("Tests passed")
  await answer()
  expect(el.textContent).toContain("Tests failed")

  await show({ revision: 3, full: true, title: "Not tested", workspace: "b" })
  expect(el.textContent).not.toContain("Tests failed")
  await answer()
  expect(el.textContent).toContain("Not tested")
  await act(async () => root.unmount())
})
