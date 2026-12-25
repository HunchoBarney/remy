// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { MotionConfig } from "motion/react"
import { expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { Inbound } from "@/bridge/types"
import { TooltipProvider } from "@/components/ui/tooltip"
import { RemyProvider } from "@/state"
import { Shell } from "@/shell"

vi.mock("@/views/settings", () => ({ SettingsView: () => null }))
vi.mock("@/views/home", () => ({ Home: () => null }))
vi.mock("@/components/home-dither", () => ({ HomeDither: () => null }))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

it("drops a local lookup and open note confirmation on Home change, not reconnect", async () => {
  let receive!: (message: Inbound) => void
  const client = new RemyClient({ send() {}, subscribe(fn) { receive = fn; return () => {} } })
  const host = document.createElement("div")
  document.body.append(host)
  const root = createRoot(host)
  const home = (id: string) => receive({ type: "settings", settings: { epoch: id, account_key: id, hotkey: "", apps: [] } })
  const query = () => host.querySelector<HTMLInputElement>('[aria-label="Search notes"]')?.value
  client.start()
  try {
    receive({ type: "connection", state: "online" })
    home("a")
    await act(async () => root.render(
      <RemyProvider client={client}><MotionConfig reducedMotion="always"><TooltipProvider>
        <Shell native={false} />
      </TooltipProvider></MotionConfig></RemyProvider>
    ))
    await act(async () => { await client.submitDraft("Find Instagram in my notes") })
    await vi.waitFor(async () => { await act(async () => {}); expect(query()).toBe("instagram") })
    await act(async () => {
      receive({ type: "connection", state: "offline" })
      receive({ type: "connection", state: "online" })
    })
    expect(query()).toBe("instagram")
    await act(async () => { host.querySelector('[aria-label="Note options"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })) })
    await act(async () => { [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent === "Move to Trash…")!.click() })
    await vi.waitFor(async () => { await act(async () => {}); expect(document.body.textContent).toContain("Move to Trash?") })
    expect(document.body.textContent).toContain("Move to Trash?")
    await act(async () => home("b"))
    expect(document.body.textContent).not.toContain("Move to Trash?")
    await act(async () => [...host.querySelectorAll("button")].find(b => b.textContent.includes("Notes & Memory"))!.click())
    expect(query()).toBe("")
  } finally {
    act(() => root.unmount())
    host.remove()
    client.dispose()
  }
})
