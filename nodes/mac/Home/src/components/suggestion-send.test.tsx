// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { MotionGlobalConfig } from "motion/react"
import { toast } from "sonner"
import { afterEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { Inbound, Outbound, Suggestion } from "@/bridge/types"
import { TooltipProvider } from "@/components/ui/tooltip"
import { openDetail } from "@/lib/detail"
import { RemyProvider } from "@/state"
import { DetailHost } from "./details"
import { Proactive } from "./proactive"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
MotionGlobalConfig.skipAnimations = true
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn() }) }))
const offer: Suggestion = {
  id: "deck", kind: "follow_up", title: "Send the deck", at: 1,
  offer: { label: "Send", request: "Send the deck" },
  draft: { app: "slack", to: [{ name: "Sam" }], text: "Here it is" },
}
let dispose: () => void
afterEach(() => {
  dispose()
  vi.useRealTimers()
  vi.clearAllMocks()
})

function mount(suggestion: Suggestion, cards?: boolean) {
  vi.useFakeTimers()
  const sent: Outbound[] = []
  let receive!: (m: Inbound) => void
  const client = new RemyClient({ send: (m) => sent.push(m), subscribe: (l) => { receive = l; return () => {} } })
  client.start()
  receive({ type: "suggestions", suggestions: [suggestion] })
  const host = document.createElement("div")
  document.body.append(host)
  const root = createRoot(host)
  dispose = () => { act(() => root.unmount()); openDetail(null); host.remove(); client.dispose() }
  act(() => root.render(<RemyProvider client={client}><TooltipProvider>
    {cards !== undefined && <Proactive cards={cards} onChat={() => {}} />}
    <DetailHost container={document.body} go={() => {}} />
  </TooltipProvider></RemyProvider>))
  return { sent, receive }
}

function submit() {
  const { sent, receive } = mount(offer)
  act(() => openDetail({ kind: "suggestion", id: offer.id }))
  const send = [...document.querySelectorAll("button")].find((b) => b.textContent === "Send")!
  act(() => { send.click(); send.click() })
  const writes = sent.filter((m) => m.type === "suggestion.act")
  expect(writes).toHaveLength(1)
  return { id: writes[0].id, receive, send }
}

it.each([true, false])("waits for the matching answer on a direct offer (cards: %s)", async (cards) => {
  const direct: Suggestion = {
    id: "cleanup", kind: "offer", title: "Old promotions", at: 1,
    rule: { id: "gmail.cleanup", label: "Cleanup" },
    offer: { label: "Review cleanup", request: "Review old promotions" },
  }
  const { sent, receive } = mount(direct, cards)
  const button = [...document.querySelectorAll("button")].find((b) => b.textContent === "Review cleanup")!
  const writes = () => sent.filter((m) => m.type === "suggestion.act")
  act(() => { button.click(); button.click() })
  expect(writes()).toHaveLength(1)
  await act(async () => receive({ type: "suggestions", id: "other", suggestions: [direct] }))
  expect(toast).not.toHaveBeenCalled()
  await act(async () => receive({ type: "error", id: writes()[0].id, error: "Unavailable" }))
  expect(toast.error).toHaveBeenCalledWith("Unavailable")
  expect(toast).not.toHaveBeenCalled()
  act(() => button.click())
  await act(async () => receive({ type: "suggestions", id: writes()[1].id, suggestions: [] }))
  expect(toast).toHaveBeenCalledExactlyOnceWith("Review cleanup")
})

it("keeps the draft on failure without claiming a send", async () => {
  const { receive, id } = submit()
  await act(async () => receive({ type: "error", id, error: "Unavailable" }))
  expect(toast).not.toHaveBeenCalledWith("Sent to Sam")
  expect(document.querySelector('[role="alert"]')?.textContent).toMatch(/not confirmed.*Unavailable/i)
  expect(document.querySelector("textarea")?.value).toBe("Here it is")
})

it("does not equate accepting a suggestion with delivery", async () => {
  const { receive, id, send } = submit()
  await act(async () => receive({ type: "suggestions", id: "other", suggestions: [offer] }))
  expect(toast).not.toHaveBeenCalled()
  expect(send.disabled).toBe(true)
  await act(async () => receive({ type: "suggestions", id, suggestions: [] }))
  expect(toast).toHaveBeenCalledExactlyOnceWith("Send requested")
})

it("does not announce the old Home's acceptance after switching", async () => {
  const { receive, id } = submit()
  await act(async () => {
    receive({ type: "suggestions", id, suggestions: [] })
    receive({ type: "snapshot.clear" })
  })
  expect(toast).not.toHaveBeenCalled()
})

it("isolates an old send failure from a new offer with the same ID", async () => {
  const { receive, id } = submit()
  await act(async () => {
    receive({ type: "snapshot.clear" })
    receive({ type: "suggestions", suggestions: [offer] })
    receive({ type: "error", id, error: "Private old Home error" })
    openDetail({ kind: "suggestion", id: offer.id })
  })
  expect(document.body.textContent).not.toContain("Private old Home error")
})

it("waits out a slow turn before calling the send unconfirmed", async () => {
  const { receive, id, send } = submit()
  await act(async () => vi.advanceTimersByTimeAsync(60_000))
  expect(document.querySelector('[role="alert"]')).toBeNull()
  expect(send.disabled).toBe(true)
  await act(async () => receive({ type: "suggestions", id, suggestions: [] }))
  expect(toast).toHaveBeenCalledExactlyOnceWith("Send requested")
})

it.each([true, false])("waits out a slow turn on a direct offer (cards: %s)", async (cards) => {
  const direct: Suggestion = {
    id: "cleanup", kind: "offer", title: "Old promotions", at: 1,
    rule: { id: "gmail.cleanup", label: "Cleanup" },
    offer: { label: "Review cleanup", request: "Review old promotions" },
  }
  const { sent, receive } = mount(direct, cards)
  act(() => [...document.querySelectorAll("button")].find((b) => b.textContent === "Review cleanup")!.click())
  await act(async () => vi.advanceTimersByTimeAsync(60_000))
  expect(toast.error).not.toHaveBeenCalled()
  await act(async () => receive({ type: "suggestions", id: sent.find((m) => m.type === "suggestion.act")!.id, suggestions: [] }))
  expect(toast).toHaveBeenCalledExactlyOnceWith("Review cleanup")
})

it("leaves a timeout explicitly unconfirmed", async () => {
  submit()
  await act(async () => vi.advanceTimersByTimeAsync(121_000))
  expect(document.querySelector('[role="alert"]')?.textContent).toMatch(/not confirmed/i)
  expect(toast).not.toHaveBeenCalledWith("Sent to Sam")
})
