// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import { TooltipProvider } from "@/components/ui/tooltip"
import { RemyProvider } from "@/state"
import { MockWork } from "@/work/mock"
import type { Work } from "@/work/model"
import { WorkProvider, WorkStore } from "@/work/store"
import { Bots } from "./bots"
import { Route } from "./route"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate
Element.prototype.scrollIntoView ??= () => {}
let root: Root | undefined
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ""; localStorage.clear() })

async function open(id: string, features: string[] = [], change: (work: Work) => void = () => {}) {
  const source = new MockWork("live"), route = new Route()
  change(source.read())
  route.go({ area: "bots", id })
  let receive: (message: never) => void = () => {}
  const client = new RemyClient({ send: vi.fn(), subscribe: (l) => { receive = l; return () => {} } })
  client.start()
  receive({ type: "features", types: features } as never)
  const el = document.body.appendChild(document.createElement("div"))
  root = createRoot(el)
  await act(async () => root!.render(<TooltipProvider><RemyProvider client={client}><WorkProvider store={new WorkStore(source)}><Bots route={route} container={null} /></WorkProvider></RemyProvider></TooltipProvider>))
  const click = (at: Element | null | undefined) => act(async () => { at!.dispatchEvent(new MouseEvent("click", { bubbles: true })) })
  const limits = () => el.querySelector('section[aria-label="Limits"]')
  const settle = () => act(async () => { await new Promise((done) => setTimeout(done, source.delay + 50)) })
  const button = (name: string) => [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === name || b.getAttribute("aria-label") === name)
  const press = async (name: string) => { await click(button(name)); await settle() }
  const type = (field: Element, value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value)
    field.dispatchEvent(new Event("input", { bubbles: true }))
  })
  const leave = async (field: Element) => { await act(async () => { field.dispatchEvent(new FocusEvent("focusout", { bubbles: true })) }); await settle() }
  const enter = async (field: Element) => { await act(async () => { field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })) }); await settle() }
  const part = (label: string) => el.querySelector(`section[aria-label="${label}"]`)
  return {
    el, route, source, limits, button, press, type, leave, enter, part,
    bot: () => source.read().agents.find((a) => a.id === id),
    pick: async (now: string, next: string) => {
      await click([...limits()!.querySelectorAll("button")].find((b) => b.textContent === now))
      const choices = [...document.querySelectorAll("[cmdk-item]")]
      await click(choices.find((c) => c.textContent === next))
      await act(async () => { await new Promise((done) => setTimeout(done, source.delay + 50)) })
      return choices.map((c) => c.textContent)
    },
  }
}

it("lets him see and lift what holds a bot back", async () => {
  const { source, limits, pick } = await open("atlas")
  const atlas = () => source.read().agents.find((a) => a.id === "atlas")!
  expect(limits()?.textContent).toBe("LimitsAsk before it runsScheduled runsChangesAllowedTo-dos and eventsTitles and times")
  await pick("Titles and times", "Everything")
  expect(atlas().sees).toBe("all")
  await pick("Scheduled runs", "Every run")
  expect(atlas().asks).toBe("always")
})

it("offers a bot only the limits that fit it, and Remy none", async () => {
  const scout = await open("scout")
  expect(scout.limits()?.textContent).toBe("LimitsAsk before it runsNeverChangesAllowed")
  expect(await scout.pick("Never", "Every run")).toEqual(["Every run", "Never"])
  act(() => root?.unmount())
  expect((await open("remy")).limits()).toBeNull()
})

it("runs a bot now, once, and shows the run on its page", async () => {
  const { source, press, button, el } = await open("scout")
  await press("Run now")
  await press("Run now")
  expect(source.read().threads.filter((t) => t.id === "thr_scout")).toHaveLength(1)
  expect(el.textContent).toContain("Run now")
  expect(source.read().threads.find((t) => t.id === "thr_scout")?.state).toBe("running")
  await press("Pause")
  expect((button("Run now") as HTMLButtonElement).disabled).toBe(true)
})

it("takes a new time and says when it runs next", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 9, 14, 7, 0) })
  const { bot, part, type, leave, el } = await open("juno", ["bots.schedule"])
  expect(part("Runs")?.textContent).toContain("Next run today at 8:00")
  const time = el.querySelector('input[aria-label="Time"]')!
  await type(time, "06:15")
  await leave(time)
  expect(bot()?.schedule?.minute).toBe(6 * 60 + 15)
  expect(part("Runs")?.textContent).toContain("Next run tomorrow at 6:15")
  vi.useRealTimers()
})

it("keeps a schedule's time zone when its time changes, and holds the field while that is saved", async () => {
  const { source, bot, part, type, leave, el } = await open("juno")
  await act(async () => { await source.run({ type: "agent.update", agent: "juno", patch: { schedule: { minute: 480, time_zone: "Europe/Paris" } } }) })
  const time = el.querySelector<HTMLInputElement>('input[aria-label="Time"]')!
  await type(time, "09:30")
  await act(async () => { time.dispatchEvent(new FocusEvent("focusout", { bubbles: true })) })
  expect(time.readOnly).toBe(true)
  await leave(time)
  expect(bot()?.schedule).toEqual({ minute: 570, time_zone: "Europe/Paris" })
  expect(time.readOnly).toBe(false)
  expect(part("Runs")).not.toBeNull()
})

it("promises no time while bot schedules are off", async () => {
  const { part } = await open("juno")
  expect(part("Runs")?.textContent).toContain("Bot schedules are off, so it only runs when you ask.")
  expect(part("Runs")?.textContent).not.toContain("Next run")
})

it("renames a bot, and leaves Remy its name", async () => {
  const scout = await open("scout")
  await scout.press("Edit name")
  const name = scout.el.querySelector('input[aria-label="Name"]')!
  await scout.type(name, "Hawk")
  await scout.enter(name)
  expect(scout.bot()?.name).toBe("Hawk")
  act(() => root?.unmount())
  const remy = await open("remy")
  expect(remy.button("Edit name")).toBeUndefined()
  expect(remy.button("Run now")).toBeUndefined()
  expect(remy.button("Delete bot")).toBeUndefined()
})

it("asks once before deleting a bot, then keeps only its name on its chats", async () => {
  const { source, route, press, bot } = await open("atlas")
  await press("Delete bot")
  expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain("Its past chats stay, with its name.")
  expect(bot()).toBeDefined()
  await press("Delete")
  expect(bot()).toBeUndefined()
  expect(route.read()).toEqual({ area: "bots" })
  act(() => route.go({ area: "bots", page: "chat", id: "day" }))
  expect(document.body.textContent).toContain("Atlas was deleted. This chat takes no more messages.")
  expect(document.querySelector('textarea[aria-label="Reply"]')).toBeNull()
  expect(source.read().threads.find((t) => t.id === "day")?.agent).toBe("atlas")
})

it("keeps a conversation started on a bot's page in Bots, with the page behind it", async () => {
  const { route, type, enter, el } = await open("scout")
  const ask = el.querySelector('textarea[aria-label="Ask Scout"]')!
  await type(ask, "What is cheap today?")
  await enter(ask)
  expect(route.read()).toMatchObject({ area: "bots", page: "chat" })
  expect(document.body.textContent).toContain("What is cheap today?")
  await act(async () => route.step(-1))
  expect(route.read()).toEqual({ area: "bots", id: "scout" })
  expect(el.textContent).toContain("What is cheap today?")
})

it("says how its past work ended", async () => {
  const { part, source } = await open("pixel")
  const text = part("Work")!.textContent!
  const failed = source.read().threads.find((t) => t.agent === "pixel" && t.state === "failed")!
  expect(text).toContain(failed.title + failed.step)
  expect(text).not.toContain("Nothing yet")
})

it("says once that a task it lists has run, and keeps its earlier runs", async () => {
  const { part } = await open("pixel", [], (work) => {
    const task = work.threads.find((t) => t.agent === "pixel" && t.state === "failed")!
    task.title = "Tidy the icons"
    const ran = (id: string, at: number, text: string) => ({ id, at, agent: "pixel", text, thread: task.id, task: task.title, item: { kind: "agent" as const, id: "pixel" } })
    work.did = [ran("last", 3, "Pixel didn't finish its run"), ran("before", 2, "Pixel finished its run"), { ...ran("sent", 1, "Sent the icons"), item: undefined }]
  })
  const text = part("Work")!.textContent!
  expect(text).toContain("Tidy the icons")
  expect(text).not.toContain("Pixel didn't finish its run")
  expect(text).toContain("Pixel finished its runTidy the icons")
  expect(text).toContain("Sent the iconsTidy the icons")
})

it("says what another running task is doing now, not what it made before", async () => {
  const { source, part } = await open("patch", [], (work) => work.threads.push({ ...work.threads.find((t) => t.id === "reconnect")!, id: "second", title: "Second task", parent: undefined, at: 1, step: "Running the tests now", result: "Yesterday’s pull request" }))
  expect(source.read().threads.some((t) => t.id === "second")).toBe(true)
  expect(part("Work")!.textContent).toContain("Second taskRunning the tests now")
  expect(part("Work")!.textContent).not.toContain("Yesterday’s pull request")
})
