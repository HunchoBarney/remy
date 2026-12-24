// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, expect, it } from "vitest"
import { RemyClient } from "@/bridge/client"
import { TooltipProvider } from "@/components/ui/tooltip"
import { RemyProvider } from "@/state"
import { MockWork } from "@/work/mock"
import type { Thread } from "@/work/model"
import { WorkProvider, WorkStore } from "@/work/store"
import { Bar } from "./bar"
import { Route } from "./route"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let root: Root | undefined
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ""; localStorage.clear() })

const thread = (id: string, state: Thread["state"], more: Partial<Thread> = {}): Thread => ({ id, title: `Task ${id}`, agent: "patch", at: 1, state, ...more })
function mount(threads: Thread[]) {
  const source = new MockWork("live")
  const work = { ...source.read(), threads, requests: [] }
  source.read = () => work
  const client = new RemyClient({ send: () => {}, subscribe: () => () => {} })
  const el = document.body.appendChild(document.createElement("div"))
  root = createRoot(el)
  act(() => root!.render(<TooltipProvider><RemyProvider client={client}><WorkProvider store={new WorkStore(source)}><Bar route={new Route()} search={() => {}} stop={() => {}} dock={false} setDock={() => {}} /></WorkProvider></RemyProvider></TooltipProvider>))
  return [...el.querySelectorAll("button")].map((b) => b.getAttribute("aria-label")).filter((label) => /working|queued/.test(label ?? ""))
}

it("counts as working only what is working", () => {
  expect(mount([thread("a", "running"), thread("b", "queued"), thread("c", "needs_you")])).toEqual(["1 working"])
})
it("says what only waits its turn is queued", () => {
  expect(mount([thread("b", "queued"), thread("c", "needs_you")])).toEqual(["1 queued"])
})
it("leaves what only waits for him to what there is to answer", () => {
  expect(mount([thread("c", "needs_you")])).toEqual([])
})
