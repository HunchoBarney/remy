// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { MotionConfig } from "motion/react"
import { expect, it } from "vitest"
import { RemyClient } from "./bridge/client"
import type { Inbound, Outbound } from "./bridge/types"
import { DetailHost } from "./components/details"
import { TooltipProvider } from "./components/ui/tooltip"
import { openDetail } from "./lib/detail"
import { RemyProvider } from "./state"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate

it("keeps a thread open on reconnect but never opens or fetches a matching mention in the next Home", () => {
  const sent: Outbound[] = []
  let receive!: (m: Inbound) => void
  const client = new RemyClient({ send: (m) => sent.push(m), subscribe: (f) => { receive = f; return () => {} } })
  client.start()
  const push = (m: Inbound) => act(() => receive(m))
  const reads = () => sent.filter((m) => m.type === "feed.detail")
  const row = { id: "slack:channel:123", app: "slack", kind: "mention", at: 1, title: "First mention", from: { name: "Jo" } } as const
  const el = document.createElement("div")
  document.body.append(el)
  const root = createRoot(el)
  try {
    act(() => root.render(
      <TooltipProvider><MotionConfig reducedMotion="always"><RemyProvider client={client}>
        <DetailHost container={document.body} go={() => {}} />
      </RemyProvider></MotionConfig></TooltipProvider>
    ))
    push({ type: "connection", state: "online" })
    push({ type: "features", types: ["feed.detail"] })
    push({ type: "feed", items: [row] })
    act(() => openDetail({ kind: "feed", id: row.id }))
    push({ type: "connection", state: "offline" })
    push({ type: "connection", state: "online" })
    expect(document.body.textContent).toContain(row.title)
    expect(reads()).toHaveLength(1)
    push({ type: "snapshot.clear" })
    push({ type: "settings", settings: { epoch: "next", account_key: "b", hotkey: "", apps: [] } })
    push({ type: "feed", items: [{ ...row, title: "Second mention" }] })
    expect(reads()).toHaveLength(1)
    expect(document.body.textContent).not.toContain("Second mention")
    act(() => openDetail({ kind: "feed", id: row.id }))
    expect(reads()).toHaveLength(2)
    expect(document.body.textContent).toContain("Second mention")
  } finally {
    act(() => root.unmount())
    openDetail(null)
    el.remove()
    client.dispose()
  }
})
