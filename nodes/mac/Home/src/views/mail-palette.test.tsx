// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { Inbound, Outbound } from "@/bridge/types"
import { TooltipProvider } from "@/components/ui/tooltip"
import { Shell } from "@/shell"
import { RemyProvider } from "@/state"

vi.mock("@/views/settings", () => ({ SettingsView: () => null }))
vi.mock("@/views/home", () => ({ Home: () => null }))
vi.mock("@/components/home-dither", () => ({ HomeDither: () => null }))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate

const unmounts: (() => void)[] = []
afterEach(() => {
  unmounts.splice(0).forEach((unmount) => unmount())
  vi.restoreAllMocks()
})

const key = (key: string, metaKey = false) => act(() => {
  document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, metaKey, bubbles: true, cancelable: true }))
})

it("opens the first local Mail match on Enter after a cold ⌘K without asking Remy", async () => {
  let receive: (message: Inbound) => void = () => {}
  const sent: Outbound[] = []
  const client = new RemyClient({ send: (m) => sent.push(m), subscribe: (listener) => { receive = listener; return () => {} } })
  client.start()
  const push = (message: Inbound) => act(() => receive(message))
  push({ type: "connection", state: "online" })
  push({ type: "apps", apps: [{ slug: "gmail", name: "Gmail", status: "connected" }] })
  const el = document.body.appendChild(document.createElement("div"))
  const root = createRoot(el)
  act(() => root.render(<TooltipProvider><RemyProvider client={client}><Shell native={false} /></RemyProvider></TooltipProvider>))
  unmounts.push(() => { act(() => root.unmount()); el.remove(); client.dispose() })
  const row = { id: "gmail:cold", app: "gmail", kind: "reply", mail_kind: "person", title: "Marigold project", at: Date.now(), matters: false, can_reply: true } as const
  push({ type: "feed", items: [], mail: [row] })
  const opened = vi.spyOn(client, "keepFound")
  key("k", true)
  const input = document.querySelector<HTMLInputElement>("[cmdk-input]")!
  act(() => {
    input.focus()
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Marigold")
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
  key("Enter")
  expect(sent.some(m => m.type === "request")).toBe(false)
  await act(async () => { await vi.dynamicImportSettled() })
  expect(document.querySelector("[cmdk-item][aria-selected=true]")?.textContent).toContain(row.title)
  await act(async () => key("Enter"))
  await vi.waitFor(() => expect(opened).toHaveBeenCalledWith(row))
  expect(sent.some(m => m.type === "request")).toBe(false)
}, 20_000)
