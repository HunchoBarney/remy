// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { MotionConfig } from "motion/react"
import { afterEach, expect, it, vi } from "vitest"
import type { Result } from "../../../../../brain/src/core-contract"
import { RemyClient } from "@/bridge/client"
import { TooltipProvider } from "@/components/ui/tooltip"
import { RemyProvider } from "@/state"
import { MockWork } from "@/work/mock"
import { entries } from "@/work/from-core"
import type { Entry } from "@/work/model"
import { WorkProvider, WorkStore } from "@/work/store"
import { Route } from "./route"
import { ThreadView, Working } from "./thread"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate
vi.mock("@/lib/dither", () => ({ useDither: () => false }))

const AT = new Date(2026, 11, 21, 14, 0).getTime()
let root: Root | undefined
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ""; vi.useRealTimers() })

async function show(entries: Entry[]) {
  const source = new MockWork("live")
  source.entries = () => entries
  source.open = () => () => {}
  const client = new RemyClient({ send: () => {}, subscribe: () => () => {} })
  const el = document.body.appendChild(document.createElement("div"))
  root = createRoot(el)
  await act(async () => root!.render(<MotionConfig reducedMotion="always"><TooltipProvider><RemyProvider client={client}><WorkProvider store={new WorkStore(source)}><ThreadView id="chat-dmv" route={new Route({ area: "home", page: "chat", id: "chat-dmv" })} /></WorkProvider></RemyProvider></TooltipProvider></MotionConfig>))
  return el
}
const cardOf = (result: Partial<Result>) => entries([{ log: "t", seq: 1, at: AT, body: { type: "result", result: "res_1" } }], "remy", { get: (kind: string) => (kind === "result" ? { id: "res_1", ...result } : undefined) } as never, [])

it("compares things to buy with their sources and what wasn't found, and opens each one on Amazon", async () => {
  vi.useFakeTimers({ now: AT })
  const page = { url: "https://www.amazon.ca/Anker/dp/B0C6DX66TN", site: "amazon.ca" }, maker = { url: "https://www.ugreen.com/nexode", site: "ugreen.com" }
  const el = await show(cardOf({ kind: "shortlist", title: "USB-C charger", shortlist: { service: "amazon", store: "amazon.ca", currency: "CAD", checked_at: AT, options: [
    { name: "Anker 735", page, price: { amount: 39.99, ...page }, facts: [{ label: "Power", text: "65 W", url: page.url }, { label: "Cable" }], link: { url: "https://www.amazon.ca/dp/B0C6DX66TN", kind: "product" } },
    { name: "Ugreen Nexode", page: maker, facts: [{ label: "Power", text: "65 W", url: maker.url }, { label: "Cable", text: "Included", url: "https://www.rtings.com/nexode" }], link: { url: "https://www.amazon.ca/s?k=Ugreen+Nexode", kind: "search" } },
  ] } }))
  const card = el.querySelector("article[aria-label='USB-C charger']")!
  expect(card.textContent).toContain("Amazon.ca")
  const [anker, ugreen] = [...card.querySelectorAll("li")]
  expect(anker.textContent).toContain("CA$39.99amazon.ca")
  expect([...anker.querySelectorAll("dt, dd")].map((one) => one.textContent)).toEqual(["Power", "65 W", "Cable", "Not found"])
  expect(ugreen.textContent).toContain("Price not found")
  expect([...card.querySelectorAll("a")].map((a) => [a.textContent, a.getAttribute("href")])).toEqual([
    ["Anker 735", page.url], ["amazon.ca", page.url], ["Open on Amazon", "https://www.amazon.ca/dp/B0C6DX66TN"],
    ["Ugreen Nexode", maker.url], ["Included", "https://www.rtings.com/nexode"], ["Search Amazon", "https://www.amazon.ca/s?k=Ugreen+Nexode"],
  ])
})

it("gives a meal as words to copy, and only DoorDash's home page", async () => {
  vi.useFakeTimers({ now: AT })
  const page = { url: "https://saffron.example/menu", site: "saffron.example" }
  const el = await show(cardOf({ kind: "shortlist", title: "Vegetarian dinner", shortlist: { service: "doordash", place: "Kitsilano, Vancouver", currency: "CAD", checked_at: AT, options: [
    { name: "Paneer tikka bowl", from: "Saffron House", page, price: { amount: 18.5, ...page }, facts: [{ label: "Vegetarian", text: "Marked V", url: page.url }] },
  ] } }))
  const card = el.querySelector("article[aria-label='Vegetarian dinner']")!
  expect(card.textContent).toContain("Kitsilano, Vancouver")
  expect([...card.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual([page.url, page.url, "https://www.doordash.com/"])
  const wrote = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue()
  await act(async () => [...card.querySelectorAll("button")].find((one) => one.textContent?.includes("Copy order"))!.click())
  expect(wrote).toHaveBeenCalledWith("Paneer tikka bowl\nSaffron House")
})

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

it("says whose words they are only where a bot speaks beside Remy", async () => {
  const say = (id: string, agent: string): Entry => ({ id, kind: "say", at: AT, agent, text: "Words " + id })
  const bot = new MockWork("live").read().agents.find((a) => a.face >= 0)!
  expect((await show([say("a", "remy")])).querySelector(".talk-remy")).not.toBeNull()
  act(() => root?.unmount())
  document.body.innerHTML = ""
  const el = await show([say("a", "remy"), { id: "y", kind: "you", at: AT, text: "And you?" }, say("b", bot.id)])
  expect(el.querySelector(".talk-remy")).toBeNull()
  expect([...el.querySelectorAll(".talk-lead")].slice(0, 2).map((lead) => lead.childElementCount)).toEqual([1, 1])
})

it("says when a conversation started and when it picked up again", async () => {
  vi.useFakeTimers({ now: AT })
  const you = (id: string, at: number): Entry => ({ id, at, kind: "you", text: id })
  const el = await show([you("a", AT - 26 * 3_600_000), you("b", AT - 26 * 3_600_000 + 60_000), you("c", AT - 60_000)])
  const times = [...el.querySelectorAll("[role=log] time")].map((one) => one.textContent!)
  expect(times).toHaveLength(2)
  expect(times[0]).toMatch(/^Yesterday/)
  expect(times[1]).toMatch(/^1:59/)
})

it("shows no time for a question he has answered, only for his answer", async () => {
  vi.useFakeTimers({ now: AT })
  const el = await show([
    { id: "a", at: AT - 5 * 3_600_000, kind: "you", text: "Send it" },
    { id: "b", at: AT - 3 * 3_600_000, kind: "request", request: "gone" } as Entry,
    { id: "c", at: AT - 3_600_000, kind: "notice", text: "You said yes" },
  ])
  expect([...el.querySelectorAll("[role=log] time")].map((one) => one.textContent)).toEqual(["9:00 AM", "1:00 PM"])
})

it("keeps the newest line in sight when the offline notice makes it shorter, but not if he scrolled up", async () => {
  const resized = new Map<Element, () => void>()
  vi.stubGlobal("ResizeObserver", class { constructor(private then: () => void) {} observe(el: Element) { resized.set(el, this.then) } unobserve() {} disconnect() {} })
  const el = await show([{ id: "a", at: AT, kind: "you", text: "Fix the login" }])
  vi.unstubAllGlobals()
  const log = el.querySelector<HTMLElement>("[role=log]")!
  let height = 500
  Object.defineProperties(log, { scrollHeight: { get: () => 800 }, clientHeight: { get: () => height } })
  const scroll = (top: number) => act(async () => { log.scrollTop = top; log.dispatchEvent(new Event("scroll")) })
  const resize = (to: number) => act(async () => { height = to; resized.get(log)!() })
  await resize(500)
  await scroll(300)
  await resize(450)
  expect(log.scrollTop).toBe(800)
  await scroll(100)
  await resize(400)
  expect(log.scrollTop).toBe(100)
})

it("stays at the step he opened when a second line in the box makes it shorter", async () => {
  const resized = new Map<Element, () => void>()
  vi.stubGlobal("ResizeObserver", class { constructor(private then: () => void) {} observe(el: Element) { resized.set(el, this.then) } unobserve() {} disconnect() {} })
  const el = await show([{ id: "a", at: AT, kind: "you", text: "Fix the login" }])
  vi.unstubAllGlobals()
  const log = el.querySelector<HTMLElement>("[role=log]")!
  let height = 500, lines = 800
  Object.defineProperties(log, { scrollHeight: { get: () => lines }, clientHeight: { get: () => height } })
  const scroll = (top: number) => act(async () => { log.scrollTop = top; log.dispatchEvent(new Event("scroll")) })
  const resize = (to: number) => act(async () => { height = to; resized.get(log)!() })
  await resize(500)
  await scroll(300)
  lines = 1400
  await resize(480)
  expect(log.scrollTop).toBe(300)
})

it("counts no seconds while Remy thinks, only while it does something", async () => {
  vi.useFakeTimers({ now: AT })
  const store = new WorkStore(new MockWork("live")), el = document.body.appendChild(document.createElement("div"))
  root = createRoot(el)
  const says = async (step?: string) => {
    const thread = { ...store.read().threads[0], state: "running" as const, step, started_at: AT - 4_000 }
    await act(async () => root!.render(<MotionConfig reducedMotion="always"><WorkProvider store={store}><Working thread={thread} lead={false} /></WorkProvider></MotionConfig>))
    return el.textContent
  }
  expect(await says()).toBe("Thinking")
  expect(await says("Thinking")).toBe("Thinking")
  expect(await says("Reading your calendar")).toBe("Reading your calendar4s")
})
