// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { Inbound, Outbound } from "@/bridge/types"
import { RemyProvider } from "@/state"
import { BotApprovals, BotWork, requestedBot } from "./bots-home"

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

it("polls a running bot only while the window is shown, and once on its return", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval"] })
  const sent: Outbound[] = []
  let push: (message: Inbound) => void = () => {}
  const client = new RemyClient({ send: (m) => sent.push(m), subscribe: (listener) => { push = listener; return () => {} } })
  const host = document.body.appendChild(document.createElement("div"))
  const root = createRoot(host)
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false)
  const gets = () => sent.filter((m) => m.type === "bots.get")
  const answer = () => act(async () => push({ type: "bots", revision: 1, tracking: false, id: gets().at(-1)!.id!, history: [
    { id: "job", bot: "writer", request: "Review the launch notes", at: 1, state: "running" },
  ], bots: [
    { name: "Writer", id: "writer", version: 1, avatar: 2, instructions: "Summarize", trigger: "manual", paused: false, tasks: "off", calendar: "off" },
  ] }))
  const show = (on: boolean) => act(() => { hidden.mockReturnValue(!on); document.dispatchEvent(new Event("visibilitychange")) })
  client.start()
  push({ type: "features", types: ["bots.v1"] })
  push({ type: "connection", state: "online" })
  try {
    await act(async () => root.render(<RemyProvider client={client}><BotWork openBots={() => {}} /></RemyProvider>))
    await answer()
    await act(async () => { vi.advanceTimersByTime(2500) })
    expect(gets()).toHaveLength(2)
    await answer()

    show(false)
    await act(async () => { vi.advanceTimersByTime(30_000) })
    expect(gets()).toHaveLength(2)

    show(true)
    expect(gets()).toHaveLength(3)
    await answer()
    await act(async () => { vi.advanceTimersByTime(2500) })
    expect(gets()).toHaveLength(4)
  } finally {
    act(() => root.unmount())
    host.remove()
    client.dispose()
    vi.useRealTimers()
    vi.restoreAllMocks()
  }
})

it("puts a bot waiting for his yes in Needs you with what it will read, not under Working on", async () => {
  const sent: Outbound[] = []
  let push: (message: Inbound) => void = () => {}
  const client = new RemyClient({ send: (m) => sent.push(m), subscribe: (listener) => { push = listener; return () => {} } })
  const host = document.body.appendChild(document.createElement("div"))
  const root = createRoot(host)
  const openBots = vi.fn()
  const answer = (state: "waiting" | "running", revision: number) => act(async () => push({ type: "bots", revision, tracking: false, id: sent.filter((m) => m.type.startsWith("bots.")).at(-1)!.id!, history: [
    { id: "job", bot: "planner", request: "Plan tomorrow morning", at: 1, state },
  ], bots: [
    { name: "Day planner", id: "planner", version: 1, avatar: 1, instructions: "Plan my day", trigger: "manual", paused: false, tasks: "ask", calendar: "off" },
  ] }))
  const button = (label: string) => host.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!
  client.start()
  push({ type: "features", types: ["bots.v1"] })
  push({ type: "connection", state: "online" })
  try {
    await act(async () => root.render(<RemyProvider client={client}><section id="needs"><BotApprovals openBots={openBots} /></section><section id="working"><BotWork openBots={openBots} /></section></RemyProvider>))
    const needs = host.querySelector("#needs")!, working = host.querySelector("#working")!
    await answer("waiting", 1)
    expect(working.textContent).toBe("")
    expect(needs.textContent).toContain("Day planner · Needs your yes to run")
    expect(needs.textContent).toContain("Plan tomorrow morning")
    expect(needs.textContent).toContain("Instructions · Plan my day")
    expect(needs.textContent).toContain("Ask each run · Open Remy tasks")
    act(() => button("Open Day planner").click())
    expect(openBots).toHaveBeenCalledTimes(1)
    expect(requestedBot.take(client)).toBe("planner")

    await act(async () => button("Allow Day planner once").click())
    expect(sent.at(-1)).toMatchObject({ type: "bots.change", command: { op: "approve", run: "job" } })
    await act(async () => push({ type: "error", id: sent.at(-1)!.id!, error: "That bot changed. Refresh and check its settings." }))
    expect(needs.querySelector("[role=alert]")!.textContent).toContain("That bot changed")
    expect(working.textContent).toBe("")
    await act(async () => button("Allow Day planner once").click())
    await answer("running", 2)
    expect(needs.textContent).toBe("")
    expect(working.textContent).toContain("Day planner · Working")

    await act(async () => { void client.bots() })
    await answer("waiting", 3)
    await act(async () => button("Decline Day planner").click())
    expect(sent.at(-1)).toMatchObject({ type: "bots.change", command: { op: "stop", run: "job" } })
    act(() => push({ type: "connection", state: "offline" }))
    expect(button("Allow Day planner once").disabled && button("Decline Day planner").disabled).toBe(true)
  } finally {
    act(() => root.unmount())
    host.remove()
    client.dispose()
  }
})
