// @vitest-environment happy-dom
import { act, StrictMode, useState } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { Bot, Inbound, Outbound } from "@/bridge/types"
import { RemyProvider } from "@/state"
import { BotsView } from "./bots"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanup: (() => void)[] = []
afterEach(() => {
  cleanup.splice(0).forEach(fn => fn())
  vi.restoreAllMocks()
})

const bot: Bot = { id: "planner", name: "Planner", avatar: 1, version: 1, paused: false, trigger: "daily", instructions: "Summarize the next deadlines.", tasks: "allow", calendar: "ask" }
const online = { type: "connection", state: "online" } as const
const features: Inbound = { type: "features", types: ["bots.v1"] }

function setup() {
  const sent: Outbound[] = []
  let emit: (message: Inbound) => void = () => {}
  const client = new RemyClient({ send: m => sent.push(m), subscribe: fn => { emit = fn; return () => {} } })
  const host = document.body.appendChild(document.createElement("div"))
  const root = createRoot(host)
  cleanup.push(() => { act(() => root.unmount()); host.remove(); client.dispose() })
  client.start()
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true)
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false)
  const enter = (key = "bots") => act(() => root.render(<StrictMode><RemyProvider client={client}><BotsView key={key} /></RemyProvider></StrictMode>))
  const push = (message: Inbound) => act(() => emit(message))
  const visits = () => sent.filter(m => m.type === "bots.change" && m.command.op === "visit")
  return { client, host, root, sent, enter, push, visits, focus, hidden }
}

it.each(["offline", "paused", "signed out", "signing in", "hidden", "background", "hidden pane"])("never defers a daily visit opened while %s", state => {
  const { enter, push, visits, hidden, focus, host } = setup()
  if (state !== "offline") push(online)
  if (state !== "signed out") push(features)
  if (state === "signing in") push({ type: "settings", settings: { hotkey: "", apps: [], account_key: "" } })
  if (state === "paused") push({ type: "paused", paused: true })
  if (state === "hidden") hidden.mockReturnValue(true)
  if (state === "background") focus.mockReturnValue(false)
  if (state === "hidden pane") host.hidden = true
  enter()
  hidden.mockReturnValue(false)
  focus.mockReturnValue(true)
  host.hidden = false
  push(features)
  push({ type: "settings", settings: { hotkey: "", apps: [], account_key: "home" } })
  push(online)
  push({ type: "paused", paused: false })
  expect(visits()).toHaveLength(0)
  enter("back")
  expect(visits()).toHaveLength(1)
})

it("sends a visit only on foreground entry, not reconnect, unpause or another sign-in", async () => {
  const { enter, push, visits, sent } = setup()
  push(online)
  push(features)
  enter()
  expect(visits()).toHaveLength(1)
  await act(async () => {
    push({ type: "bots", id: visits()[0].id, revision: 1, tracking: false, bots: [bot], history: [] })
  })
  push({ type: "connection", state: "offline" })
  push(online)
  push({ type: "paused", paused: true })
  push({ type: "paused", paused: false })
  push({ type: "snapshot.clear" })
  push({ type: "features", types: [] })
  push(features)
  expect(visits()).toHaveLength(1)
  expect(sent.some(m => m.type === "bots.get")).toBe(true)
})

it("still visits on the next entry when a Home reset closed the view instead of remounting it", async () => {
  const { client, root, push, visits } = setup()
  let start = "bots"
  let go: (view: string) => void = () => {}
  function Pane() {
    const [view, setView] = useState(start)
    go = setView
    return view === "bots" ? <BotsView /> : null
  }
  push(online)
  push(features)
  act(() => root.render(<StrictMode><RemyProvider client={client}><Pane /></RemyProvider></StrictMode>))
  expect(visits()).toHaveLength(1)
  start = "home"
  push({ type: "snapshot.clear" })
  expect(visits()).toHaveLength(1)
  await act(async () => go("bots"))
  expect(visits()).toHaveLength(2)
})

it("explains storage and hosted plan usage before saving and all effective inputs before approval", async () => {
  const { host, enter, push, sent } = setup()
  push(online)
  push(features)
  enter()
  const run = { id: "run", bot: bot.id, request: "Only before noon.", state: "waiting" as const, at: 1 }
  await act(async () => {
    for (const m of sent.filter(m => m.type === "bots.get" || m.type === "bots.change")) {
      push({ type: "bots", id: m.id, revision: 1, tracking: false, bots: [bot], history: [run] })
    }
  })
  const click = (name: string) => act(() => [...host.querySelectorAll("button")].find(b => b.textContent?.includes(name))!.click())
  click("Planner")
  const review = host.querySelector('[role="tabpanel"][data-state="active"]')!.textContent!.split("Allow once")[0]
  for (const value of [run.request, bot.instructions, "Allowed", "Open Remy tasks", "Ask each run", "Remy calendar", "hosted AI", "plan", "run history"]) expect(review).toContain(value)
  click("New bot")
  const editor = document.querySelector('[role="dialog"]')!.textContent!.split("Create bot")[0]
  for (const value of ["hosted AI", "plan", "instructions", "run history", "requests", "results"]) expect(editor).toContain(value)
})

it("keeps each specialist’s draft through switches, ignores stale acknowledgements and clears on sign-out", async () => {
  const { host, enter, push, sent, client } = setup()
  push(online)
  push(features)
  enter()
  const snapshot = { type: "bots" as const, revision: 1, tracking: false, history: [], bots: [bot, { ...bot, name: "Writer", id: "writer" }] }
  await act(async () => {
    for (const m of sent.filter(m => m.type === "bots.get" || m.type === "bots.change")) push({ ...snapshot, id: m.id })
  })
  const click = (name: string) => act(() => [...host.querySelectorAll("button")].find(b => b.textContent?.includes(name))!.click())
  const input = () => host.querySelector<HTMLInputElement>('input[aria-label^="Ask "]')!
  const type = (text: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(), text)
    input().dispatchEvent(new Event("input", { bubbles: true }))
  })
  click("Planner")
  type("Plan Friday")
  click("Writer")
  expect(input().value).toBe("")
  type("Edit this")
  click("Planner")
  expect(input().value).toBe("Plan Friday")
  act(() => host.querySelector<HTMLButtonElement>('[aria-label="Send to bot"]')!.click())
  const run = sent.at(-1)!
  expect(run).toMatchObject({ type: "bots.change", command: { op: "run", bot: bot.id, request: "Plan Friday" } })
  type("Plan Saturday")
  click("Writer")
  await act(async () => { push({ ...snapshot, id: run.id }) })
  expect(input().value).toBe("Edit this")
  click("Planner")
  expect(input().value).toBe("Plan Saturday")
  push({ type: "snapshot.clear" })
  await act(async () => {
    const load = client.bots()
    push({ ...snapshot, id: sent.at(-1)!.id })
    await load
  })
  expect(host.querySelector('input[aria-label^="Ask "]')).toBeNull()
  click("Planner")
  expect(input().value).toBe("")
  click("Writer")
  expect(input().value).toBe("")
  push({ type: "settings", settings: { hotkey: "", apps: [], account_key: "home" } })
  type("In this home only")
  push({ type: "settings", settings: { hotkey: "", apps: [], account_key: "other" } })
  expect(host.querySelector('input[aria-label^="Ask "]')).toBeNull()
  expect(host.textContent).not.toContain("In this home only")
})

it("keeps an unsent specialist draft when the user leaves Bots and comes back in the same Home, but not after a reset", async () => {
  const { host, root, push, sent, client } = setup()
  let start = "bots"
  let go: (view: string) => void = () => {}
  function Pane() {
    const [view, setView] = useState(start)
    go = setView
    return view === "bots" ? <BotsView /> : <p>Home</p>
  }
  push(online)
  push(features)
  act(() => root.render(<StrictMode><RemyProvider client={client}><Pane /></RemyProvider></StrictMode>))
  const snapshot = { type: "bots" as const, revision: 1, tracking: false, history: [], bots: [bot, { ...bot, name: "Writer", id: "writer" }] }
  await act(async () => {
    for (const m of sent.filter(m => m.type === "bots.get" || m.type === "bots.change")) push({ ...snapshot, id: m.id })
  })
  const click = (name: string) => act(() => [...host.querySelectorAll("button")].find(b => b.textContent?.includes(name))!.click())
  const input = () => host.querySelector<HTMLInputElement>('input[aria-label^="Ask "]')!
  const type = (text: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(), text)
    input().dispatchEvent(new Event("input", { bubbles: true }))
  })
  click("Planner")
  type("Unsent for Planner")
  click("Writer")
  type("Unsent for Writer")
  await act(async () => go("home"))
  expect(host.querySelector('input[aria-label^="Ask "]')).toBeNull()
  await act(async () => go("bots"))
  click("Planner")
  expect(input().value).toBe("Unsent for Planner")
  click("Writer")
  expect(input().value).toBe("Unsent for Writer")
  expect(sent.filter(m => m.type === "bots.change" && m.command.op === "run")).toHaveLength(0)
  await act(async () => go("home"))
  start = "home"
  push({ type: "snapshot.clear" })
  await act(async () => {
    const load = client.bots()
    push({ ...snapshot, id: sent.at(-1)!.id })
    await load
  })
  await act(async () => go("bots"))
  click("Planner")
  expect(input().value).toBe("")
  click("Writer")
  expect(input().value).toBe("")
})

it.each(["after", "before"])("does not bring back a sent request as a draft when the user leaves Bots and returns %s it is acknowledged", async when => {
  const { host, root, push, sent, client } = setup()
  let go: (view: string) => void = () => {}
  function Pane() {
    const [view, setView] = useState("bots")
    go = setView
    return view === "bots" ? <BotsView /> : <p>Home</p>
  }
  push(online)
  push(features)
  act(() => root.render(<StrictMode><RemyProvider client={client}><Pane /></RemyProvider></StrictMode>))
  const snapshot = { type: "bots" as const, revision: 1, tracking: false, history: [], bots: [bot] }
  await act(async () => {
    for (const m of sent.filter(m => m.type === "bots.get" || m.type === "bots.change")) push({ ...snapshot, id: m.id })
  })
  const click = (name: string) => act(() => [...host.querySelectorAll("button")].find(b => b.textContent?.includes(name))!.click())
  const input = () => host.querySelector<HTMLInputElement>('input[aria-label^="Ask "]')!
  click("Planner")
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(), "Plan Friday")
    input().dispatchEvent(new Event("input", { bubbles: true }))
  })
  act(() => host.querySelector<HTMLButtonElement>('[aria-label="Send to bot"]')!.click())
  const run = sent.at(-1)!
  expect(run).toMatchObject({ type: "bots.change", command: { op: "run", bot: bot.id, request: "Plan Friday" } })
  await act(async () => go("home"))
  if (when === "before") await act(async () => go("bots"))
  await act(async () => { push({ ...snapshot, revision: 2, id: run.id }) })
  if (when === "after") await act(async () => go("bots"))
  click("Planner")
  expect(input().value).toBe("")
})
