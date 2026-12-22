// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { MotionConfig } from "motion/react"
import { afterEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import { TooltipProvider } from "@/components/ui/tooltip"
import { RemyProvider } from "@/state"
import { MockWork } from "@/work/mock"
import type { Entry } from "@/work/model"
import { WorkProvider, WorkStore } from "@/work/store"
import { Route } from "./route"
import { ThreadView } from "./thread"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate
vi.mock("@/lib/dither", () => ({ useDither: () => false }))

const AT = new Date(2026, 11, 21, 14, 0).getTime()
let root: Root | undefined
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ""; vi.useRealTimers() })

it("shows his answer, and a finished task's pull request with its number, state and size", async () => {
  vi.useFakeTimers({ now: AT })
  const source = new MockWork("live")
  const entries: Entry[] = [
    { id: "e1", at: AT, kind: "you", text: "Make empty notes return a helpful error." },
    { id: "e2", at: AT + 1, kind: "notice", text: "You answered: Which should an empty note return? — Return an error" },
    { id: "e3", at: AT + 2, kind: "made", title: "Return an error for empty notes", text: "Rejects blank notes with a clear message.", url: "https://github.com/acme/notes-api/pull/12",
      pull: { number: 12, title: "Return an error for empty notes", state: "open", url: "https://github.com/acme/notes-api/pull/12", checks: [{ name: "Checks", state: "pass" }] }, stats: { files: 2, added: 17, removed: 2 } },
  ]
  source.entries = () => entries
  source.open = () => () => {}
  const client = new RemyClient({ send: () => {}, subscribe: () => () => {} })
  const route = new Route({ area: "home", page: "chat", id: "chat-dmv" })
  const el = document.body.appendChild(document.createElement("div"))
  root = createRoot(el)
  await act(async () => root!.render(<MotionConfig reducedMotion="always"><TooltipProvider><RemyProvider client={client}><WorkProvider store={new WorkStore(source)}><ThreadView id="chat-dmv" route={route} /></WorkProvider></RemyProvider></TooltipProvider></MotionConfig>))
  const text = el.querySelector("main, [role=log]")?.textContent ?? el.textContent!
  expect(text).toContain("You answered: Which should an empty note return? — Return an error")
  expect(text).toContain("Return an error for empty notes")
  expect(text).toContain("#12")
  expect(text).toContain("Open")
  expect(text).toContain("2 files")
  expect(text).toContain("+17")
  expect(text).toContain("−2")
  expect(el.querySelector('a[href="https://github.com/acme/notes-api/pull/12"]')).not.toBeNull()
})
