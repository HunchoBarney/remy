// @vitest-environment happy-dom
import { act, type ReactNode } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { FeedItem, Inbound, Outbound } from "@/bridge/types"
import { TooltipProvider } from "@/components/ui/tooltip"
import { RemyProvider } from "@/state"
import { MockWork } from "@/work/mock"
import { WorkProvider, WorkStore } from "@/work/store"
import { Bots } from "./bots"
import { Route } from "./route"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate
Element.prototype.scrollIntoView ??= () => {}

let shut = () => {}
beforeEach(() => {
  Object.assign(window, { webkit: { messageHandlers: { remy: { postMessage: vi.fn() } } }, remyHomeKey: "home-a" })
})
afterEach(() => {
  shut()
  document.body.innerHTML = ""
  localStorage.clear()
  delete (window as { webkit?: unknown }).webkit
  delete window.remyHomeKey
})

/** Home's window as it opens: a page with nothing in memory but what this Mac kept. Opening another drops the one before. */
async function open(page: (route: Route) => ReactNode, start: (route: Route) => void = () => {}, source = new MockWork("live")) {
  shut()
  const route = new Route(), sent: Outbound[] = []
  start(route)
  let receive: (message: Inbound) => void = () => {}
  const client = new RemyClient({ send: (message) => { sent.push(message) }, subscribe: (listener) => { receive = listener; return () => {} } })
  client.start()
  const el = document.body.appendChild(document.createElement("div")), root = createRoot(el)
  shut = () => { shut = () => {}; act(() => root.unmount()); el.remove(); client.dispose() }
  await act(async () => root.render(<TooltipProvider><RemyProvider client={client}><WorkProvider store={new WorkStore(source)}>{page(route)}</WorkProvider></RemyProvider></TooltipProvider>))
  const field = (name: string) => document.querySelector<HTMLTextAreaElement>(`[aria-label="${name}"]`)
  const settle = () => act(async () => { await new Promise((done) => setTimeout(done, source.delay + 50)) })
  const button = (name: string) => [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === name || b.getAttribute("aria-label") === name)
  return {
    client, route, source, sent, field, button, settle,
    push: (message: Inbound) => act(() => receive(message)),
    type: (name: string, value: string) => act(async () => {
      const at = field(name)!
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(at), "value")!.set!.call(at, value)
      at.dispatchEvent(new Event("input", { bubbles: true }))
    }),
    press: async (name: string) => { await act(async () => { button(name)!.click() }); await settle() },
    go: (place: Parameters<Route["go"]>[0]) => act(async () => { route.go(place) }),
  }
}

const mail: FeedItem = { id: "gmail:a", connection_key: "work", app: "gmail", kind: "reply", from: { name: "Dana Wu" }, title: "Contract", at: Date.now(), reply_expected: true }

it("brings back an unsent Home reply when the window opens again", async () => {
  const first = await open(() => null)
  first.push({ type: "feed", items: [mail] } as Inbound)
  act(() => first.client.setReplyDraft("gmail:a", "Fine, go ahead"))
  const next = await open(() => null)
  expect(next.client.state.replyEdits).toEqual({ "gmail:a": "Fine, go ahead" })
})

const bots = (route: Route) => <Bots route={route} container={null} />
const newBot = (route: Route) => route.go({ area: "bots", page: "new" })
const words = "Watch flight prices to Vancouver every morning"

it("keeps New bot's words on Close", async () => {
  const page = await open(bots, newBot)
  await page.type("What should it do?", words)
  await page.press("Close")
  await page.go({ area: "bots", page: "new" })
  expect(page.field("What should it do?")!.value).toBe(words)
})

it("keeps New bot's words when it couldn't be made and the window closes", async () => {
  const source = new MockWork("live")
  source.run = () => Promise.reject(new Error("Couldn’t reach Remy"))
  const page = await open(bots, newBot, source)
  await page.type("What should it do?", words)
  await page.press([...document.querySelectorAll("button")].find((b) => b.textContent?.startsWith("Create"))!.textContent!)
  expect(page.field("What should it do?")!.value).toBe(words)
  const next = await open(bots, newBot)
  expect(next.field("What should it do?")!.value).toBe(words)
})
