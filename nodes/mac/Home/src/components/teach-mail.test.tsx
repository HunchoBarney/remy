// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import { mockRecentMail } from "@/bridge/mock-recent"
import type { Inbound, Outbound } from "@/bridge/types"
import { TooltipProvider } from "@/components/ui/tooltip"
import { RemyProvider } from "@/state"
import { inboxItems } from "@/lib/inbox"
import { SettingsView } from "@/views/settings"
import { HomeMail } from "./home-mail"

const toasts = vi.hoisted(() => [] as { title: string; description?: string; undo: () => void }[])
vi.mock("sonner", () => ({ toast: (title: string, more: { description?: string; action: { onClick: () => void } }) => toasts.push({ title, description: more.description, undo: more.action.onClick }) }))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
;(Element.prototype as { animate?: unknown }).animate = undefined

function show(features: string[], view = <HomeMail needs={3} />, state: object = {}) {
  const sent: Outbound[] = []
  const client = new RemyClient({ send: (message) => { sent.push(message) }, subscribe: () => () => {} })
  client.state = { ...client.state, features, connection: "online", mail: mockRecentMail(Date.now()), apps: [{ slug: "gmail", name: "Gmail", status: "connected" }] as never, ...state }
  const el = document.createElement("div")
  document.body.append(el)
  const root = createRoot(el)
  act(() => root.render(<RemyProvider client={client}><TooltipProvider>{view}</TooltipProvider></RemyProvider>))
  return { el, sent, client, buttons: () => [...el.querySelectorAll<HTMLButtonElement>("button[aria-label='This needs me']")], hear: (message: object) => act(async () => (client as unknown as { receive: (message: Inbound) => void }).receive(message as Inbound)),
    done: () => { act(() => root.unmount()); el.remove() } }
}

it("says an email needs him with one tap, says what that changed, and takes it back", async () => {
  const { sent, buttons, hear, done } = show(["mail.teach"])
  await act(async () => buttons()[0].click())
  const first = sent.at(-1) as Extract<Outbound, { type: "feed.act" }>
  expect(first).toMatchObject({ type: "feed.act", action: "teach", needs: true })
  await hear({ type: "feed", id: first.id, items: [], taught: { app: "gmail", id: "a", name: "Jordan Park", needs: true } })
  expect(toasts.at(-1)?.title).toBe("New mail from Jordan Park goes to Needs you now")
  await act(async () => toasts.at(-1)!.undo())
  expect(sent.at(-1)).toMatchObject({ type: "feed.act", item: first.item, action: "teach", needs: null })
  done()
})

it("offers it only where the brain can learn it, and never on mail he answered", () => {
  const old = show([])
  expect(old.buttons()).toEqual([])
  old.done()
  const { el, buttons, done } = show(["mail.teach"])
  expect(buttons().length).toBeGreaterThan(0)
  expect(buttons().length).toBe([...el.querySelectorAll("li")].filter((row) => !row.textContent?.includes("Replied")).length)
  done()
})

it("keeps an email he says needs him, even beside the card about it", () => {
  const { client, done } = show([])
  const id = "gmail:k:bill"
  const item = { id, app: "gmail", kind: "reply", title: "Your bill is ready", at: 1, reply_expected: null }
  const card = { id: "card", kind: "offer", title: "Pay the bill", at: 1, mail_actions: [], card: { sources: [id] } }
  const shown = (needed?: "said" | "sender", judged = false) => inboxItems({ ...client.state, stale: {}, feed: [item], suggestions: [card], mail: [{ ...item, mail_kind: "bill", matters: true, needed }] } as never, judged).feed.length
  expect([shown(), shown("sender"), shown("said")]).toEqual([0, 0, 1])
  expect([shown(undefined, true), shown("sender", true), shown("said", true)]).toEqual([0, 1, 1])
  done()
})

it("says which mailbox each thing he taught is for, and forgets the one he picks", () => {
  const key = (n: string) => n.repeat(64)
  const taught = ["a", "b", "c"].map((n) => ({ box: "gmail:" + key(n), connection_key: "key-" + n, app: "gmail", id: "crew@brew.test", name: "Brew", needs: false }))
  const apps = [{ slug: "gmail", name: "Gmail", status: "connected", accounts: [{ key: "key-a", account: "Personal", status: "connected" }, { key: "key-b", account: "Work", status: "connected" }] }]
  const { el, sent, done } = show([], <SettingsView section="apps" />, { taught, apps })
  const forget = [...el.querySelectorAll<HTMLButtonElement>("button[aria-label^=Forget]")]
  expect(forget.map((button) => button.getAttribute("aria-label"))).toEqual(["Forget Brew in Personal", "Forget Brew in Work"])
  act(() => forget[1].click())
  expect(sent.at(-1)).toMatchObject({ type: "feed.unmute", sender: "crew@brew.test", taught: taught[1].box })
  done()
  const one = show([], <SettingsView section="apps" />, { taught: taught.slice(0, 2), apps: [{ ...apps[0], accounts: apps[0].accounts.slice(1) }] })
  expect([...one.el.querySelectorAll("button[aria-label^=Forget]")].map((button) => button.getAttribute("aria-label"))).toEqual(["Forget Brew"])
  one.done()
})
