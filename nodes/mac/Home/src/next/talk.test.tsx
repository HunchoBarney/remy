// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { Inbound, Outbound, Settings } from "@/bridge/types"
import { TooltipProvider } from "@/components/ui/tooltip"
import { RemyProvider } from "@/state"
import { MockWork } from "@/work/mock"
import type { About, Thread, Work } from "@/work/model"
import { WorkProvider, WorkStore } from "@/work/store"
import { Route } from "./route"
import { NextShell } from "./shell"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate
vi.mock("@/lib/dither", () => ({ useDither: () => false }))
vi.mock("@/components/details", () => ({ DetailHost: () => null }))
vi.mock("@/views/home", () => ({ Home: ({ ask }: Record<string, React.ReactNode>) => <>{ask}</> }))
vi.mock("@/views/inbox", () => ({ Inbox: () => null }))
const told = vi.hoisted(() => vi.fn())
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: told }), Toaster: () => null }))

let root: Root | undefined
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ""; told.mockClear(); vi.restoreAllMocks() })

/** Work that says where his words would go, and can gain a conversation he started by voice. */
class Heard extends MockWork {
  to: (string | About | null)[] = []
  private said: Thread[] = []
  private made?: { from: Work; work: Work }
  private told = new Set<() => void>()
  talk = (to: string | About | null) => { this.to.push(to) }
  private elsewhere = new Set<string>()
  spoke = (thread: string) => !this.elsewhere.has(thread)
  constructor() {
    super("live")
    const { read, subscribe } = this
    this.read = () => {
      const from = read()
      if (this.made?.from !== from) this.made = { from, work: { ...from, threads: [...this.said, ...from.threads] } }
      return this.made!.work
    }
    this.subscribe = (listener) => { const off = subscribe(listener); this.told.add(listener); return () => { off(); this.told.delete(listener) } }
  }
  start(id: string, at = Date.now(), here = true) {
    if (!here) this.elsewhere.add(id)
    this.said = [{ ...this.read().threads.find((t) => t.agent === "remy")!, id, title: "Said", agent: "remy", at, project: undefined, about: undefined }, ...this.said]
    this.made = undefined
    this.told.forEach((l) => l())
  }
}
const look = (hidden: boolean) => { vi.spyOn(document, "hidden", "get").mockReturnValue(hidden); document.dispatchEvent(new Event("visibilitychange")) }

const settings: Settings = { appOnly: true, talk: true, hotkey: "", apps: [] }
async function open(work: MockWork = new MockWork("live"), first: Inbound[] = []) {
  const sent: Outbound[] = [], listeners = new Set<(message: Inbound) => void>(), route = new Route()
  const client = new RemyClient({ send: (message) => { sent.push(message) }, subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener) } })
  client.start()
  first.forEach((message) => listeners.forEach((listener) => listener(message)))
  const el = document.body.appendChild(document.createElement("div"))
  root = createRoot(el)
  await act(async () => {
    root!.render(<TooltipProvider><RemyProvider client={client}><WorkProvider store={new WorkStore(work, () => {})}><NextShell native route={route} /></WorkProvider></RemyProvider></TooltipProvider>)
    await vi.dynamicImportSettled()
  })
  const push = (message: Inbound) => act(async () => listeners.forEach((listener) => listener(message)))
  const button = (name: string) => el.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)
  await push({ type: "connection", state: "online" })
  return { el, sent, route, push, button }
}

it("has a talk button only where the Mac and the brain take speech", async () => {
  const { sent, push, button } = await open()
  await push({ type: "settings", settings: { ...settings, talk: undefined } })
  expect(button("Talk to Remy")).toBeNull()
  await push({ type: "settings", settings })
  await act(async () => button("Talk to Remy")!.click())
  expect(sent.at(-1)).toMatchObject({ type: "voice.start" })
})

it("shows the open microphone on every area, and closes it from any of them", async () => {
  const { el, sent, route, push, button } = await open()
  await push({ type: "settings", settings })
  expect(button("Close microphone")).toBeNull()
  await push({ type: "voice", state: "listening", partial: "" })
  const open_ = () => el.querySelector('[aria-label="Microphone open"]')
  for (const area of ["home", "code", "bots", "mail", "calendar", "contacts", "notes", "devices", "settings"] as const) {
    await act(async () => { route.go({ area }); await vi.dynamicImportSettled() })
    expect(open_()?.textContent, area).toBe("Listening")
  }
  await push({ type: "voice", state: "listening", partial: "Move my dentist appointment to the first free morning next week" })
  expect(open_()!.textContent).toMatch(/^….*free morning next week$/)
  await push({ type: "voice", state: "speaking", partial: "" })
  expect(open_()!.textContent).toBe("Speaking")
  await push({ type: "connection", state: "offline" })
  await act(async () => button("Close microphone")!.click())
  expect(sent.at(-1)).toMatchObject({ type: "voice.stop" })
  await push({ type: "voice", state: "standby" })
  expect(open_()).toBeNull()
}, 30_000)

it("says why the microphone didn't open", async () => {
  const { sent, push, button } = await open()
  await push({ type: "settings", settings })
  await act(async () => button("Talk to Remy")!.click())
  await push({ type: "error", id: (sent.at(-1) as { id: string }).id, error: "Allow Remy to use the microphone." })
  expect(told).toHaveBeenCalledExactlyOnceWith("Allow Remy to use the microphone.")
})

it("sends what he says to the conversation in front of him: the page's, the Dock's while it is open, else a new one", async () => {
  const work = new Heard()
  const { route, push, el } = await open(work)
  expect(work.to).toEqual([])
  await push({ type: "settings", settings })
  expect(work.to).toEqual([null])
  const thread = work.read().threads.find((t) => !t.project && !t.about)!
  await act(async () => { route.go({ area: "home", page: "chat", id: thread.id }); await vi.dynamicImportSettled() })
  expect(work.to.at(-1)).toBe(thread.id)
  await act(async () => { route.go({ area: "calendar" }); await vi.dynamicImportSettled() })
  expect(work.to.at(-1)).toBeNull()
  const issue = work.read().issues.find((i) => i.project && !work.read().threads.some((t) => t.about?.id === i.id))!
  await act(async () => { route.go({ area: "code", page: "issues", id: issue.id }); await vi.dynamicImportSettled() })
  await act(async () => { [...el.querySelectorAll("button")].find((b) => b.title === "Remy (⌘J)")!.click() })
  expect(work.to.at(-1)).toMatchObject({ kind: "issue", id: issue.id })
  await act(async () => { el.querySelector<HTMLButtonElement>('aside[aria-label="Remy"] button[aria-label="Close"]')!.click() })
  expect(work.to.at(-1)).toBeNull()
}, 30_000)

it("opens the conversation he starts by voice: on its page, or in the Dock while that is open", async () => {
  const work = new Heard()
  const { route, push, el } = await open(work)
  await push({ type: "settings", settings })
  await act(async () => work.start("thr_said_elsewhere"))
  expect(route.read()).toEqual({ area: "home" })
  await push({ type: "voice", state: "listening", partial: "" })
  expect(route.read()).toEqual({ area: "home" })
  await act(async () => work.start("thr_said_old", Date.now() - 86_400_000))
  expect(route.read()).toEqual({ area: "home" })
  await act(async () => { work.start("thr_said_one"); await vi.dynamicImportSettled() })
  expect(route.read()).toEqual({ area: "home", page: "chat", id: "thr_said_one" })
  expect(work.to.at(-1)).toBe("thr_said_one")
  await act(async () => { route.go({ area: "calendar" }); await vi.dynamicImportSettled() })
  await act(async () => { [...el.querySelectorAll("button")].find((b) => b.title === "Remy (⌘J)")!.click() })
  await act(async () => work.start("thr_said_two"))
  expect(route.read()).toEqual({ area: "calendar" })
  expect(work.to.at(-1)).toBe("thr_said_two")
}, 30_000)

it("starts a new conversation when he talks to it with the window closed, and goes on in that one", async () => {
  const work = new Heard()
  const { route, push } = await open(work)
  await push({ type: "settings", settings })
  const thread = work.read().threads.find((t) => !t.project && !t.about)!
  await act(async () => { route.go({ area: "home", page: "chat", id: thread.id }); await vi.dynamicImportSettled() })
  await act(async () => look(true))
  expect(work.to.at(-1)).toBeNull()
  await push({ type: "voice", state: "listening", partial: "" })
  expect(work.to.at(-1)).toBeNull()
  await act(async () => { work.start("thr_said_away"); await vi.dynamicImportSettled() })
  expect(work.to.at(-1)).toBe("thr_said_away")
  await push({ type: "voice", state: "standby" })
  expect(work.to.at(-1)).toBeNull()
  await act(async () => look(false))
  expect(work.to.at(-1)).toBe("thr_said_away")
}, 30_000)

it("says again where his words go as the microphone opens and closes, since a conversation he started may not have arrived", async () => {
  const work = new Heard()
  const { route, push } = await open(work)
  await push({ type: "settings", settings })
  work.to = []
  await push({ type: "voice", state: "listening", partial: "" })
  expect(work.to).toEqual([null])
  await push({ type: "voice", state: "thinking", partial: "" })
  expect(work.to).toEqual([null])
  await push({ type: "voice", state: "standby" })
  expect(work.to).toEqual([null, null])
  await act(async () => work.start("thr_said_late"))
  expect(route.read()).toEqual({ area: "home" })
  await push({ type: "voice", state: "listening", partial: "" })
  expect(work.to).toEqual([null, null, null])
})

it("leaves a conversation he started on another Mac alone", async () => {
  const work = new Heard()
  const { route, push } = await open(work)
  await push({ type: "settings", settings })
  await push({ type: "voice", state: "listening", partial: "" })
  await act(async () => work.start("thr_said_there", Date.now(), false))
  expect(route.read()).toEqual({ area: "home" })
  expect(work.to.at(-1)).toBeNull()
  await act(async () => { work.start("thr_said_here"); await vi.dynamicImportSettled() })
  expect(work.to.at(-1)).toBe("thr_said_here")
}, 30_000)

it("keeps one talk in one conversation with the window hidden and the Dock open", async () => {
  const work = new Heard()
  const { route, push, el } = await open(work)
  await push({ type: "settings", settings })
  await act(async () => { route.go({ area: "calendar" }); await vi.dynamicImportSettled() })
  await act(async () => { [...el.querySelectorAll("button")].find((b) => b.title === "Remy (⌘J)")!.click() })
  await push({ type: "voice", state: "listening", partial: "" })
  await act(async () => work.start("thr_said_dock"))
  await push({ type: "voice", state: "standby" })
  await act(async () => look(true))
  expect(work.to.at(-1)).toBeNull()
  await push({ type: "voice", state: "listening", partial: "" })
  await act(async () => { work.start("thr_said_hidden"); await vi.dynamicImportSettled() })
  expect(work.to.at(-1)).toBe("thr_said_hidden")
  expect(route.read()).toEqual({ area: "calendar" })
}, 30_000)

it("opens the conversation he is in when the window opens while he talks", async () => {
  const work = new Heard()
  work.start("thr_said_begun")
  const { route } = await open(work, [{ type: "settings", settings }, { type: "voice", state: "listening", partial: "" }])
  expect(route.read()).toEqual({ area: "home", page: "chat", id: "thr_said_begun" })
  expect(work.to.at(-1)).toBe("thr_said_begun")
}, 30_000)
