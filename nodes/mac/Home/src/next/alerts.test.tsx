// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { toast } from "sonner"
import { afterEach, expect, it, vi } from "vitest"
import { MockWork } from "@/work/mock"
import { emptyWork, type Work } from "@/work/model"
import { WorkProvider, WorkStore, type WorkSource } from "@/work/store"
import { Alerts } from "./alerts"
import { Route } from "./route"

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn() }) }))

let root: Root
afterEach(() => { act(() => root.unmount()); vi.clearAllMocks() })

it.each(["loading", "loaded"])("says once that a conversation finished, when the app opened while it was %s", async (start) => {
  const seed = new MockWork("live").read()
  const thread = { ...seed.threads[0], id: "t1", parent: undefined, about: undefined, state: "running" as const, title: "Fix it" }
  const before: Work = { ...seed, threads: [thread], requests: [] }
  let now = start === "loading" ? emptyWork : before
  const listeners = new Set<() => void>()
  const source = { read: () => now, subscribe: (l: () => void) => { listeners.add(l); return () => { listeners.delete(l) } } } as unknown as WorkSource
  const push = (work: Work) => act(async () => { now = work; listeners.forEach((l) => l()) })
  const route = new Route()
  route.go({ area: "settings" })
  root = createRoot(document.createElement("div"))
  await act(async () => root.render(<WorkProvider store={new WorkStore(source)}><Alerts route={route} /></WorkProvider>))
  await push(before)
  expect(toast).not.toHaveBeenCalled()
  await push({ ...before, threads: [{ ...thread, state: "done" }] })
  await push({ ...now })
  expect(vi.mocked(toast).mock.calls).toEqual([[expect.stringMatching(/ finished$/), expect.objectContaining({ description: "Fix it" })]])
})
