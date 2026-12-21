// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { Inbound, Outbound } from "@/bridge/types"
import { RemyProvider } from "@/state"
import { BotWork, requestedBot } from "./bots-home"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

it("stops a specialist from its Stream row without opening it, and opens it from the row", async () => {
  const sent: Outbound[] = []
  let push: (message: Inbound) => void = () => {}
  const client = new RemyClient({ send: (m) => sent.push(m), subscribe: (listener) => { push = listener; return () => {} } })
  const host = document.body.appendChild(document.createElement("div"))
  const root = createRoot(host)
  const openBots = vi.fn()
  client.start()
  push({ type: "features", types: ["bots.v1"] })
  push({ type: "connection", state: "online" })
  try {
    await act(async () => root.render(<RemyProvider client={client}><BotWork openBots={openBots} /></RemyProvider>))
    await act(async () => push({ type: "bots", revision: 1, tracking: false, id: sent.at(-1)!.id, history: [
      { id: "job", bot: "writer", request: "Review the launch notes", at: 1, state: "running" },
    ], bots: [
      { name: "Writer", id: "writer", version: 1, avatar: 2, instructions: "Summarize", trigger: "manual", paused: false, tasks: "off", calendar: "off" },
    ] }))
    const row = host.querySelector<HTMLElement>('[data-press-row][role="button"]')!
    expect(row.getAttribute("aria-label")).toBe("Writer: Review the launch notes")
    const stop = host.querySelector<HTMLButtonElement>('[aria-label="Stop Writer"]')!
    act(() => stop.click())
    expect(sent.at(-1)).toMatchObject({ type: "bots.change", command: { op: "stop", run: "job" } })
    act(() => stop.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })))
    expect(openBots).not.toHaveBeenCalled()
    expect(requestedBot.take(client)).toBeUndefined()
    const sends = sent.length
    act(() => row.click())
    expect(openBots).toHaveBeenCalledTimes(1)
    expect(requestedBot.take(client)).toBe("writer")
    act(() => row.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })))
    expect(openBots).toHaveBeenCalledTimes(2)
    expect(sent.slice(sends).some((m) => m.type === "bots.change")).toBe(false)
  } finally {
    act(() => root.unmount())
    host.remove()
    client.dispose()
  }
})
