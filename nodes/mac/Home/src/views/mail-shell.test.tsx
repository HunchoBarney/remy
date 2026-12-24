// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import { keepNavigation, takeNavigation } from "@/bridge/native"
import type { Inbound } from "@/bridge/types"
import { TooltipProvider } from "@/components/ui/tooltip"
import { openMail, takeMailIntent } from "@/lib/mail"
import { Shell } from "@/shell"
import { RemyProvider } from "@/state"

vi.mock("@/views/mail", () => ({ MailPage: () => <p>Mail is open</p> }))
vi.mock("@/views/inbox", () => ({ Inbox: () => <p>Inbox is open</p> }))
vi.mock("@/views/home", () => ({ Home: () => null }))
vi.mock("@/components/home-dither", () => ({ HomeDither: () => null }))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate

const unmounts: (() => void)[] = []
afterEach(() => { unmounts.splice(0).forEach((unmount) => unmount()) })

function mount(native = false) {
  let say: (message: Inbound) => void = () => {}
  const client = new RemyClient({ send: () => {}, subscribe: (listener) => { say = listener; return () => {} } })
  client.start()
  const el = document.body.appendChild(document.createElement("div"))
  const root = createRoot(el)
  act(() => root.render(<TooltipProvider><RemyProvider client={client}><Shell native={native} /></RemyProvider></TooltipProvider>))
  unmounts.push(() => { act(() => root.unmount()); el.remove(); client.dispose() })
  return { el, offer: (types: string[]) => act(() => say({ type: "features", types })), names: () => [...el.querySelectorAll("nav button")].map((button) => button.getAttribute("aria-label")) }
}

const place = { account: "work", thread: "t1" }

it("puts Mail in Inbox's place once the brain offers it, with the same shortcut, and gives it back after", async () => {
  const { el, offer, names } = mount()
  const before = names()
  expect(before).not.toContain("Mail")
  act(() => openMail(place))
  expect(el.textContent).not.toContain("Mail is open")
  offer(["mail.v1"])
  expect(names()).toEqual(before.map((name) => name === "Inbox" ? "Mail" : name))
  offer([])
  expect(names()).toEqual(before)
})

it("still opens Inbox while Mail has its place", async () => {
  const { el, offer } = mount(true)
  offer(["mail.v1"])
  await act(async () => { window.dispatchEvent(new CustomEvent("remy:navigate", { detail: { type: "navigate", view: "inbox" } })) })
  await vi.waitFor(() => expect(el.textContent).toContain("Inbox is open"))
})

it("goes where the Mac asked before it was listening, and leaves that for the new app", async () => {
  const stop = keepNavigation()
  window.dispatchEvent(new CustomEvent("remy:navigate", { detail: { type: "navigate", view: "inbox" } }))
  const { el } = mount(true)
  await vi.waitFor(() => expect(el.textContent).toContain("Inbox is open"))
  stop()
  expect(takeNavigation()).toMatchObject({ view: "inbox" })
})

it("comes forward when something opens a conversation, and goes when the brain takes Mail back", async () => {
  const { el, offer } = mount()
  offer(["mail.v1"])
  await act(async () => openMail(place))
  await vi.waitFor(() => expect(el.textContent).toContain("Mail is open"))
  offer([])
  expect(el.textContent).not.toContain("Mail is open")
  takeMailIntent({ kind: "show" })
})
