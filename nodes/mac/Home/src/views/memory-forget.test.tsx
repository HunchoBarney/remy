// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { toast } from "sonner"
import { expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { Inbound, Outbound } from "@/bridge/types"
import { RemyProvider } from "@/state"
import { Memory } from "./memory"

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

it.each([[true, "Forgotten here. Removing from long-term memory…"], [false, "Forgotten here."]])(
  "says only what Forget finished (long-term copy pending: %s)", async (pending, message) => {
    const sent: Outbound[] = []
    let receive!: (message: Inbound) => void
    const client = new RemyClient({ send: m => sent.push(m), subscribe(fn) { receive = fn; return () => {} } })
    client.start()
    const fact = { id: "fact-1", source: "saved", kind: "preference", text: "Coffee", at: 1 } as const
    receive({ type: "connection", state: "online" })
    receive({ type: "memory", facts: [fact], learning: true })
    const host = document.createElement("div")
    document.body.append(host)
    const root = createRoot(host)
    try {
      await act(async () => root.render(<RemyProvider client={client}><Memory /></RemyProvider>))
      await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Forget “Coffee”"]')!.click())
      await act(async () => [...document.querySelectorAll("button")].find(b => b.textContent === "Forget memory")!.click())
      const id = (sent.filter(m => m.type === "memory.forget").at(-1) as { id: string }).id
      await act(async () => receive({ type: "memory", id, facts: [], learning: true, forgotten: 1, ...(pending ? { pending } : {}) }))
      expect(vi.mocked(toast.success)).toHaveBeenLastCalledWith(message)
    } finally {
      act(() => root.unmount())
      host.remove()
      client.dispose()
    }
  })
