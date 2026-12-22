// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import { mockRecentMail } from "@/bridge/mock-recent"
import type { Inbound, Outbound } from "@/bridge/types"
import { TooltipProvider } from "@/components/ui/tooltip"
import { RemyProvider } from "@/state"
import { HomeMail } from "./home-mail"

const toasts = vi.hoisted(() => [] as { title: string; description?: string; undo: () => void }[])
vi.mock("sonner", () => ({ toast: (title: string, more: { description?: string; action: { onClick: () => void } }) => toasts.push({ title, description: more.description, undo: more.action.onClick }) }))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
;(Element.prototype as { animate?: unknown }).animate = undefined

function show(features: string[]) {
  const sent: Outbound[] = []
  const client = new RemyClient({ send: (message) => { sent.push(message) }, subscribe: () => () => {} })
  client.state = { ...client.state, features, connection: "online", mail: mockRecentMail(Date.now()), apps: [{ slug: "gmail", name: "Gmail", status: "connected" }] as never }
  const el = document.createElement("div")
  document.body.append(el)
  const root = createRoot(el)
  act(() => root.render(<RemyProvider client={client}><TooltipProvider><HomeMail needs={3} /></TooltipProvider></RemyProvider>))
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
