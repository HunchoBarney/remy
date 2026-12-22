// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { MotionConfig } from "motion/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { FeedItem, Inbound, MailRow, Outbound } from "@/bridge/types"
import { useMailCheck } from "@/hooks/use-mail-check"
import { closeDetail, openDetail } from "@/lib/detail"
import { RemyProvider } from "@/state"
import { DetailHost } from "./details"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate

const from = { name: "Dana Wu", handle: "dana@acme.test" }
const card: FeedItem = { id: "gmail:a", app: "gmail", kind: "reply", from, title: "Contract", at: 1, reply_expected: null }
const row = (id: string, more: Partial<MailRow>): MailRow => ({ ...card, reply_expected: undefined, id, mail_kind: "person", matters: false, ...more })

let clean = () => {}
beforeEach(() => vi.useFakeTimers())
afterEach(() => { act(() => openDetail(null)); clean(); vi.useRealTimers() })

function mount(items: FeedItem[], mail: MailRow[] = []) {
  const sent: Outbound[] = []
  let receive!: (message: Inbound) => void
  const client = new RemyClient({ send: (message) => sent.push(message), subscribe: (listener) => { receive = listener; return () => {} } })
  client.start()
  const push = (message: Inbound) => act(() => receive(message))
  push({ type: "connection", state: "online" })
  push({ type: "apps", id: sent.filter((m) => m.type === "apps.list").at(-1)!.id, apps: [{ slug: "gmail", name: "Gmail", status: "connected" }, { slug: "outlook", name: "Outlook", status: "connected" }] })
  push({ type: "feed", items, mail })
  function Page() {
    useMailCheck()
    return <DetailHost container={document.body} go={() => {}} />
  }
  const el = document.body.appendChild(document.createElement("div"))
  const root = createRoot(el)
  clean = () => { act(() => root.unmount()); el.remove(); client.dispose() }
  act(() => root.render(<MotionConfig reducedMotion="always"><RemyProvider client={client}><Page /></RemyProvider></MotionConfig>))
  const open = (id: string) => act(() => openDetail({ kind: "feed", id }))
  const box = () => document.body.querySelector<HTMLTextAreaElement>("textarea")
  return { client, sent, push, open, box }
}

it("any email a person wrote can be answered as it opens, before Remy has judged it and whatever Remy thinks", () => {
  const { open, box, push } = mount([card], [row("gmail:old", { can_reply: true })])
  open("gmail:a")
  expect(box()).not.toBeNull()
  act(() => closeDetail({ kind: "feed", id: "gmail:a" }))
  open("gmail:old")
  expect(box()).not.toBeNull()
  push({ type: "feed", items: [], mail: [row("gmail:old", { can_reply: true, reply_expected: false })] })
  expect(box()).not.toBeNull()
})

it("a newsletter, an email he already answered and Outlook mail get no reply box that couldn't send", () => {
  const { open, box } = mount([{ ...card, id: "outlook:a", app: "outlook" }], [row("gmail:news", { mail_kind: "newsletter", reply_expected: false }), row("gmail:done", { can_reply: true, answered: true })])
  for (const id of ["gmail:news", "gmail:done", "outlook:a"]) {
    open(id)
    expect(document.body.textContent, id).toContain("Contract")
    expect(box()).toBeNull()
    act(() => closeDetail({ kind: "feed", id }))
  }
})

it("looks for mail every 45 seconds while the window is on screen, never while it isn't, and stays quiet when a look fails", () => {
  const { client, sent, push } = mount([card])
  const looks = () => sent.filter((m) => m.type === "feed.get" && m.check)
  const shown = (visible: boolean) => act(() => { window.dispatchEvent(new CustomEvent("remy:window", { detail: { key: visible, visible } })) })
  shown(true)
  expect(looks()).toHaveLength(0)
  act(() => { vi.advanceTimersByTime(90_000) })
  expect(looks()).toHaveLength(2)
  const { errors } = client.state
  push({ type: "error", id: looks().at(-1)!.id!, error: "Couldn't check connected apps. Try again." })
  expect(client.state.errors).toEqual(errors)
  expect(client.state.feed).toEqual([card])
  shown(false)
  act(() => { vi.advanceTimersByTime(600_000) })
  expect(looks()).toHaveLength(2)
  shown(true)
  expect(looks()).toHaveLength(3)
})

it("looks every 15 minutes once he hasn't touched the window for three, and at once when he comes back to it", () => {
  const { sent } = mount([card])
  const looks = () => sent.filter((m) => m.type === "feed.get" && m.check).length
  const pass = (minutes: number) => act(() => { vi.advanceTimersByTime(minutes * 60_000) })
  const touch = () => act(() => { window.dispatchEvent(new Event("pointermove")) })
  for (let n = 0; n < 6; n++) { touch(); pass(1) }
  const used = looks()
  expect(used).toBe(8)
  pass(3)
  const idle = looks()
  pass(60)
  expect(looks() - idle).toBeLessThanOrEqual(4)
  const before = looks()
  pass(5)
  touch()
  touch()
  expect(looks()).toBe(before + 1)
  pass(1.5)
  expect(looks()).toBe(before + 3)
})
