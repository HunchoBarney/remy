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

it.each([true, false])("checks chat deletion even with no saved facts (confirmed: %s)", async (confirmed) => {
  const sent: Outbound[] = []
  let receive!: (message: Inbound) => void
  const client = new RemyClient({ send: m => sent.push(m), subscribe(fn) { receive = fn; return () => {} } })
  client.start()
  receive({ type: "connection", state: "online" })
  receive({ type: "memory", facts: [], learning: true })
  const host = document.createElement("div")
  document.body.append(host)
  const root = createRoot(host)
  try {
    await act(async () => root.render(<RemyProvider client={client}><Memory /></RemyProvider>))
    await act(async () => [...host.querySelectorAll("button")].find(b => b.textContent === "Forget everything")!.click())
    const dialog = document.querySelector('[role="alertdialog"]')!
    expect(dialog.textContent).toContain("Chats with files or linked work")
    expect(sent.some(m => m.type === "memory.forget")).toBe(false)
    await act(async () => [...dialog.querySelectorAll("button")].find(b => b.textContent === "Forget everything")!.click())
    const write = sent.find(m => m.type === "memory.forget")!
    expect(write).toMatchObject({ ids: "all", confirmChats: true })
    vi.mocked(toast.success).mockClear()
    await act(async () => receive({ type: "memory", id: write.id, facts: [], learning: true, forgotten: 0, pending: true, ...(confirmed ? { chatsForgotten: true as const } : {}) }))
    if (confirmed) expect(toast.success).toHaveBeenCalledWith("Saved memories and personal chats deleted here. Removing from long-term memory…")
    else {
      expect(toast.success).not.toHaveBeenCalled()
      expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("couldn’t confirm"))
    }
  } finally {
    act(() => root.unmount())
    host.remove()
    client.dispose()
  }
})
