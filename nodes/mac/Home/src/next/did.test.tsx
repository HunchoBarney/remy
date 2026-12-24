// @vitest-environment happy-dom
import { act, type ReactNode } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { Inbound } from "@/bridge/types"
import { TooltipProvider } from "@/components/ui/tooltip"
import { watchAway } from "@/lib/away"
import { RemyProvider } from "@/state"
import { MockWork } from "@/work/mock"
import type { Did, Work } from "@/work/model"
import { WorkProvider, WorkStore, type WorkSource } from "@/work/store"
import { DidView, Done } from "./did"
import { Route } from "./route"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let root: Root | undefined
let stop: (() => void) | undefined
afterEach(() => { act(() => root?.unmount()); stop?.(); stop = undefined; vi.useRealTimers(); document.body.innerHTML = ""; localStorage.clear() })

const HOUR = 3_600_000
const row = (id: string, at: number, more: Partial<Did> = {}): Did => ({ id, at, agent: "remy", text: `Row ${id}`, state: "done", ...more })
const look = (visible: boolean) => act(() => { window.dispatchEvent(new CustomEvent("remy:window", { detail: { key: visible, visible } })) })
/** He leaves, `then` passes, and he comes back. */
const away = (then: number) => { look(false); vi.setSystemTime(Date.now() + then); look(true) }

function mount(node: (route: Route) => ReactNode, did: Did[], more: Partial<Work> = {}) {
  const source = new MockWork("live")
  const work = { ...source.read(), did, ...more }
  source.read = () => work
  const olderDid = vi.fn()
  ;(source as WorkSource).olderDid = olderDid
  const send = vi.fn()
  let push: (message: Inbound) => void = () => {}
  const client = new RemyClient({ send, subscribe: (l) => { push = l; return () => {} } })
  client.start()
  const route = new Route()
  const el = document.body.appendChild(document.createElement("div"))
  root = createRoot(el)
  act(() => root!.render(<TooltipProvider><RemyProvider client={client}><WorkProvider store={new WorkStore(source)}>{node(route)}</WorkProvider></RemyProvider></TooltipProvider>))
  act(() => push({ type: "connection", state: "online" }))
  const lines = (name: string) => [...el.querySelectorAll(`section[aria-label="${name}"] .line-clamp-2`)].map((line) => line.textContent)
  const button = (text: string) => [...el.querySelectorAll("button")].find((b) => b.textContent!.trim() === text)
  const press = (text: string) => act(() => button(text)!.click())
  return { client, el, route, send, olderDid, lines, button, press }
}

it("puts what happened while he was away on top, once, and takes it off after he has looked", () => {
  const now = Date.now()
  vi.useFakeTimers({ toFake: ["Date"], now: now - 2 * HOUR })
  look(true)
  stop = watchAway()
  away(2 * HOUR)
  const home = mount((route) => <Done route={route} />, [row("new", now - HOUR), row("old", now - 3 * HOUR)])
  expect(home.lines("Since you last looked")).toEqual(["Row new"])
  expect(home.lines("What Remy did")).toEqual(["Row old"])
  away(HOUR)
  expect(home.el.querySelector('section[aria-label="Since you last looked"]')).toBeNull()
  expect(home.lines("What Remy did")).toEqual(["Row new", "Row old"])
})

it("keeps Home to a few, new ones first, and shows nothing when nothing was done", () => {
  const none = mount((route) => <Done route={route} />, [])
  expect(none.el.textContent).toBe("")
  act(() => root!.unmount())
  const many = mount((route) => <Done route={route} />, Array.from({ length: 9 }, (_, i) => row(`${i}`, Date.now() - i)))
  expect(many.lines("What Remy did")).toEqual(["Row 0", "Row 1", "Row 2", "Row 3", "Row 4"])
})

it("says what failed or isn't confirmed, and opens what a row is about", () => {
  const work = new MockWork("live").read()
  const issue = work.issues.find((i) => i.project)!, bot = work.agents.find((a) => a.id !== "remy")!, thread = work.threads.find((t) => t.project)!
  const at = Date.now()
  const url = "https://github.com/acme/notes-api/pull/7"
  const home = mount((route) => <Done route={route} />, [
    row("failed", at, { state: "failed" }),
    row("unsure", at - 1, { state: "unconfirmed" }),
    row("pull", at - 2, { thread: thread.id, item: { kind: "pull_request", url } }),
    row("issue", at - 3, { item: { kind: "issue", id: issue.id } }),
    row("bot", at - 4, { item: { kind: "agent", id: bot.id } }),
  ])
  expect(home.lines("What Remy did")).toEqual(["FailedRow failed", "Not confirmedRow unsure", "Row pull", "Row issue", "Row bot"])
  const open = (text: string) => act(() => [...home.el.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")].find((b) => b.textContent === text)!.click())
  open("Row pull")
  home.press("Open pull request")
  expect(home.send).toHaveBeenCalledWith(expect.objectContaining({ type: "open", target: url }))
  home.press("Open conversation")
  expect(home.route.read()).toEqual({ area: "code", page: "chat", id: thread.id })
  open("Row issue")
  home.press("Open issue")
  expect(home.route.read()).toEqual({ area: "code", page: "issues", id: issue.id })
  open("Row bot")
  home.press("Open bot")
  expect(home.route.read()).toEqual({ area: "bots", id: bot.id })
})

it("says which task a row is about, once, and opens that task", () => {
  const thread = new MockWork("live").read().threads.find((t) => t.project)!
  const at = Date.now()
  const { el, press, route } = mount((route) => <DidView route={route} />, [
    row("failed", at, { text: "Didn't finish what you asked", state: "failed", thread: thread.id, task: "Fix the sidebar" }),
    row("named", at - 1, { text: "Finished “Fix the sidebar”", thread: thread.id, task: "Fix the sidebar" }),
    row("mail", at - 2, { about: "Dinner Saturday?", thread: thread.id, task: "Fix the sidebar" }),
  ])
  const shown = [...el.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")]
  expect(shown.map((b) => [...b.children].map((line) => line.textContent))).toEqual([["FailedDidn't finish what you asked", "Fix the sidebar"], ["Finished “Fix the sidebar”"], ["Row mail", "Dinner Saturday?"]])
  act(() => shown[0].click())
  press("Open conversation")
  expect(route.read()).toEqual({ area: "code", page: "chat", id: thread.id })
})

it("names the people it knows, with the address one press away, and leaves what is quoted alone", () => {
  const { client, el } = mount((route) => <DidView route={route} />, [
    row("known", Date.now(), { text: "Sent an email to Dana@Example.com and nobody@example.com" }),
    row("quoted", Date.now() - 1, { text: "Finished “Write to dana@example.com”" }),
  ])
  const lines = () => [...el.querySelectorAll(".line-clamp-2")].map((line) => line.textContent)
  expect(lines()[0]).toBe("Sent an email to Dana@Example.com and nobody@example.com")
  act(() => client.contacts.keep([{ id: "dana", name: "Dana Wu", emails: [{ value: "dana@example.com" }], phones: [] }]))
  expect(lines()).toEqual(["Sent an email to Dana Wu and nobody@example.com", "Finished “Write to dana@example.com”"])
  act(() => el.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click())
  expect(el.textContent).toContain("Dana@Example.com")
})

it("keeps the address beside a name someone gave himself, and never names half an address", () => {
  const { client, el } = mount((route) => <DidView route={route} />, [
    row("claimed", Date.now(), { text: "Sent a reply to x@other.example" }),
    row("half", Date.now() - 1, { text: "Sent a reply to o'brien@example.com" }),
  ])
  const people = client.contacts.people.bind(client.contacts)
  client.contacts.people = (...args) => { const all = people(...args); return { ...all, names: new Map([...all.names, ["x@other.example", "Dana Wu"]]) } }
  act(() => client.contacts.keep([{ id: "brien", name: "Brien Lee", emails: [{ value: "brien@example.com" }], phones: [] }]))
  expect([...el.querySelectorAll(".line-clamp-2")].map((line) => line.textContent)).toEqual(["Sent a reply to Dana Wu (x@other.example)", "Sent a reply to o'brien@example.com"])
})

it("reads further back on its page, and says when it couldn't", () => {
  const page = mount((route) => <DidView route={route} />, [row("a", Date.now())], { moreDid: true, didError: "Couldn’t load more." })
  expect(page.el.querySelector("[role=alert]")!.textContent).toContain("Couldn’t load more.")
  page.press("Show earlier")
  expect(page.olderDid).toHaveBeenCalled()
})

it("shows the app Remy did it in: a connected one's logo, a Mac app's icon, and a check for his own", () => {
  const { el } = mount((route) => <DidView route={route} />, [row("mail", Date.now(), { app: "gmail" }), row("event", Date.now(), { app: "Calendar" }), row("own", Date.now(), { app: "Remy" })])
  const icon = (text: string) => [...el.querySelectorAll(".line-clamp-2")].find((line) => line.textContent === text)!.closest("button")!.previousElementSibling!
  expect(icon("Row mail").querySelector("img")?.getAttribute("src")).toContain("/gmail")
  expect(icon("Row event").querySelector("img")).toBeNull()
  expect(icon("Row event").querySelector(".lucide-calendar-days")).not.toBeNull()
  expect(icon("Row own").querySelector(".lucide-check")).not.toBeNull()
})

it("marks work he stopped apart from work that was finished", () => {
  const { el } = mount((route) => <DidView route={route} />, [row("finished", Date.now()), row("stopped", Date.now() - 1, { stopped: true })])
  expect([...el.querySelectorAll("section .group")].map((one) => [one.querySelector(".line-clamp-2")!.textContent, Boolean(one.querySelector(".lucide-check")), Boolean(one.querySelector(".lucide-circle-stop"))])).toEqual([["Row finished", true, false], ["Row stopped", false, true]])
})
