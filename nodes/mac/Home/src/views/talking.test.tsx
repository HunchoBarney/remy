// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { Inbound, Outbound, Settings } from "@/bridge/types"
import { TooltipProvider } from "@/components/ui/tooltip"
import { Shell } from "@/shell"
import { RemyProvider } from "@/state"

vi.mock("@/views/home", () => ({ Home: () => null }))
vi.mock("@/components/home-dither", () => ({ HomeDither: () => null }))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate

let unmount = () => {}
afterEach(() => unmount())

it("shows the open microphone, and closes it, on a page without the composer and while Remy is offline", () => {
  let receive: (message: Inbound) => void = () => {}
  const sent: Outbound[] = []
  const client = new RemyClient({ send: (m) => sent.push(m), subscribe: (listener) => { receive = listener; return () => {} } })
  client.start()
  const push = (message: Inbound) => act(() => receive(message))
  const el = document.body.appendChild(document.createElement("div"))
  const root = createRoot(el)
  act(() => root.render(<TooltipProvider><RemyProvider client={client}><Shell native={false} /></RemyProvider></TooltipProvider>))
  unmount = () => { act(() => root.unmount()); el.remove(); client.dispose() }
  const close = () => el.querySelector<HTMLButtonElement>('aside [aria-label="Close microphone"]')
  push({ type: "settings", settings: { hotkey: "", apps: [], appOnly: true, talk: true } satisfies Settings })
  push({ type: "connection", state: "online" })
  expect(close()).toBeNull()
  push({ type: "voice", state: "listening" })
  for (const state of ["online", "connecting", "offline"] as const) {
    push({ type: "connection", state })
    expect(close(), state).not.toBeNull()
    expect(el.textContent).toContain("Listening")
    expect(el.querySelector('[data-mic-alone] [aria-label="Close microphone"]'), "for a window too narrow for the sidebar").not.toBeNull()
  }
  act(() => close()!.click())
  expect(sent.at(-1)!.type).toBe("voice.stop")
  push({ type: "voice", state: "standby" })
  expect(close()).toBeNull()
})
