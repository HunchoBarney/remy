// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import { codeClient } from "@/bridge/code"
import type { Inbound } from "@/bridge/types"
import { TooltipProvider } from "@/components/ui/tooltip"
import { RemyProvider } from "@/state"
import { Chat } from "./chat"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate

it("hands only the selected Chat message to a draft, without sending it", async () => {
  const send = vi.fn()
  const code = vi.spyOn(codeClient, "send")
  const openCode = vi.fn()
  let push: (event: Inbound) => void = () => {}
  const client = new RemyClient({ send, subscribe: listener => { push = listener; return () => {} } })
  client.start()
  const el = document.createElement("div")
  const root = createRoot(el)
  try {
    await act(async () => root.render(
      <TooltipProvider><RemyProvider client={client}><Chat openCode={openCode} /></RemyProvider></TooltipProvider>,
    ))
    act(() => {
      push({ type: "turn", turn: { id: "1", who: "you", conversation: "t", at: 1, text: "Private draft" } })
      push({ type: "turn", turn: { id: "2", who: "remy", conversation: "t", at: 2, text: "Fix this" } })
    })
    const actions = [...el.querySelectorAll("button")].filter(b => b.textContent === "Use in Code")
    expect(actions).toHaveLength(2)
    send.mockClear()
    act(() => actions[1].click())
    expect(codeClient.getSnapshot().open?.draft).toBe("Fix this")
    expect(openCode).toHaveBeenCalledOnce()
    expect(send).not.toHaveBeenCalled()
    expect(code).not.toHaveBeenCalled()
  } finally {
    act(() => root.unmount())
    client.dispose()
    code.mockRestore()
    codeClient.consumeOpen()
  }
})
