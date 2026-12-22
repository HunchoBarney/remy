// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { MotionConfig } from "motion/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { FeedItem, Inbound, MailRow, Outbound } from "@/bridge/types"
import { Command, CommandList } from "@/components/ui/command"
import { openDetail } from "@/lib/detail"
import { RemyProvider } from "@/state"
import { DetailHost } from "./details"
import { MailSearch } from "./mail-search"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate
Element.prototype.scrollIntoView ??= () => {}

const row = (id: string, title: string, more: Partial<MailRow> = {}): MailRow =>
  ({ id: "gmail:" + id, app: "gmail", kind: "reply", from: { name: "Dana Wu", handle: "dana@acme.test" }, title, at: Date.now() - 400 * 86_400_000, mail_kind: "person", matters: false, can_reply: true, ...more })

let clean = () => {}
beforeEach(() => vi.useFakeTimers())
afterEach(() => { act(() => openDetail(null)); clean(); vi.useRealTimers() })

function mount(mail: MailRow[], features = ["feed.find", "feed.detail"]) {
  const sent: Outbound[] = []
  let receive!: (message: Inbound) => void
  const client = new RemyClient({ send: (message) => sent.push(message), subscribe: (listener) => { receive = listener; return () => {} } })
  client.start()
  const push = (message: Inbound) => act(() => receive(message))
  push({ type: "connection", state: "online" })
  push({ type: "features", types: features })
  push({ type: "apps", id: sent.filter((m) => m.type === "apps.list").at(-1)!.id, apps: [{ slug: "gmail", name: "Gmail", status: "connected" }] })
  push({ type: "feed", items: [], mail })
  const el = document.body.appendChild(document.createElement("div"))
  const root = createRoot(el)
  clean = () => { act(() => root.unmount()); el.remove(); client.dispose() }
  const type = (query: string, wait = 300) => {
    act(() => root.render(<MotionConfig reducedMotion="always"><RemyProvider client={client}>
      <Command shouldFilter={false}><CommandList><MailSearch query={query} run={(open) => open()} /></CommandList></Command>
      <DetailHost container={document.body} go={() => {}} />
    </RemyProvider></MotionConfig>))
    act(() => vi.advanceTimersByTime(wait))
  }
  const finds = () => sent.filter((m) => m.type === "feed.find")
  const options = () => [...el.querySelectorAll("[cmdk-item]")].map((item) => item.querySelector("span")!.textContent)
  const press = (title: string) => act(() => { [...el.querySelectorAll<HTMLElement>("[cmdk-item]")].find((item) => item.textContent!.includes(title))!.click() })
  return { sent, push, type, finds, options, press }
}

it("shows mail Home has at once, then what Gmail finds, once each", () => {
  const { type, finds, options, push } = mount([row("a", "Seattle offsite"), row("b", "Lunch")])
  type("sea", 100)
  expect(options()).toEqual(["Seattle offsite", "Searching Gmail…"])
  type("seattle")
  expect(finds().map((find) => find.type === "feed.find" && find.query)).toEqual(["seattle"])
  push({ type: "feed.found", id: finds()[0].id!, items: [row("old", "Your trip to Seattle"), row("a", "Seattle offsite")] })
  expect(options()).toEqual(["Seattle offsite", "Your trip to Seattle"])
})

it("finds words anywhere in a conversation Home has already opened", () => {
  const { type, options } = mount([row("a", "Lunch", { thread: [{ from: { name: "Dana Wu" }, at: 1, text: "Meet at the Seattle office", app: "gmail" }] })], ["feed.detail"])
  type("seattle")
  expect(options()).toEqual(["Lunch"])
})

it("a late answer to an earlier search never shows under a newer one", () => {
  const { type, finds, options, push } = mount([])
  type("seattle")
  type("portland")
  push({ type: "feed.found", id: finds()[0].id!, items: [row("old", "Your trip to Seattle")] })
  expect(options()).toEqual(["Searching Gmail…"])
  push({ type: "feed.found", id: finds()[1].id!, items: [] })
  expect(options()).toEqual([])
})

it("a search result opens in full with its reply box, and stays open while the search moves on", () => {
  const { type, finds, press, push, sent } = mount([])
  type("seattle")
  const found = row("old", "Seattle plans")
  push({ type: "feed.found", id: finds()[0].id!, items: [found] })
  press("Seattle plans")
  type("")
  const read = sent.find((m) => m.type === "feed.detail")
  expect(read).toMatchObject({ item: found.id })
  const thread: FeedItem["thread"] = [{ from: { name: "Dana Wu" }, at: 1, text: "Can you come to Seattle?", app: "gmail" }]
  push({ type: "feed.detail", id: read!.id, item: { ...found, thread } })
  expect(document.body.textContent).toContain("Can you come to Seattle?")
  expect(document.body.querySelector("textarea")).not.toBeNull()
  push({ type: "feed", items: [], mail: [] })
  expect(document.body.querySelector("textarea")).not.toBeNull()
})

it("says when Gmail couldn't be searched, and asks nothing of a brain that can't", () => {
  const { type, finds, options, push } = mount([])
  type("seattle")
  push({ type: "error", id: finds()[0].id!, error: "Try again." })
  expect(options()).toEqual(["Couldn’t search Gmail"])
  type("portland")
  expect(options()).toEqual(["Searching Gmail…"])
  act(() => vi.advanceTimersByTime(20_000))
  expect(options()).toEqual(["Couldn’t search Gmail"])
  clean()
  const old = mount([], ["feed.detail"])
  old.type("seattle")
  expect(old.finds()).toEqual([])
  expect(old.options()).toEqual([])
})
