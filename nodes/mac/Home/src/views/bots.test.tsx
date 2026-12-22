// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, it } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { Inbound, Outbound } from "@/bridge/types"
import { RemyProvider } from "@/state"
import { BotsView } from "./bots"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

it("forgets the open bot editor when a different home loads", async () => {
  const sent: Outbound[] = []
  let push: (message: Inbound) => void = () => {}
  const client = new RemyClient({ send: (m) => sent.push(m), subscribe: (listener) => { push = listener; return () => {} } })
  const host = document.body.appendChild(document.createElement("div"))
  const root = createRoot(host)
  client.start()
  push({ type: "features", types: ["bots.v1"] })
  push({ type: "connection", state: "online" })
  try {
    await act(async () => root.render(<RemyProvider client={client}><BotsView /></RemyProvider>))
    const snapshot = { type: "bots" as const, revision: 1, tracking: false, history: [], bots: [
      { name: "Writer", id: "writer", version: 1, avatar: 2, instructions: "Private routine", trigger: "manual" as const, paused: false, tasks: "off" as const, calendar: "off" as const },
    ] }
    await act(async () => push({ ...snapshot, id: sent.at(-1)!.id }))
    act(() => [...host.querySelectorAll("button")].find(b => b.textContent?.includes("Writer"))!.click())
    act(() => host.querySelector<HTMLButtonElement>('[aria-label="Edit bot settings"]')!.click())
    expect(document.querySelector("textarea")?.value).toBe("Private routine")
    act(() => push({ type: "snapshot.clear" }))
    await act(async () => {
      const load = client.bots()
      push({ ...snapshot, bots: [{ ...snapshot.bots[0], instructions: "New routine" }], id: sent.at(-1)!.id })
      await load
    })
    expect(document.querySelector("textarea")).toBeNull()
    expect(host.textContent).not.toContain("Private routine")
  } finally {
    act(() => root.unmount())
    host.remove()
    client.dispose()
  }
})

it("resolving a tracked thread never drafts or sends a reply, and unrelated changes do not disable Stop", async () => {
  const sent: Outbound[] = []
  let push: (message: Inbound) => void = () => {}
  const client = new RemyClient({ send: (m) => sent.push(m), subscribe: (listener) => { push = listener; return () => {} } })
  const host = document.createElement("div")
  const root = createRoot(host)
  const click = (name: string) => act(() => {
    const btn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes(name))
    expect(btn?.disabled, name).toBe(false)
    btn!.click()
  })
  client.start()
  push({ type: "features", types: ["bots.v1"] })
  push({ type: "connection", state: "online" })
  try {
    await act(async () => root.render(<RemyProvider client={client}><BotsView /></RemyProvider>))
    const job = { id: "job", bot: "writer", request: "Review", at: 1, state: "running" as const }
    const snapshot = { type: "bots" as const, revision: 1, tracking: true, history: [job], bots: [
      { name: "Writer", id: "writer", version: 1, avatar: 2, instructions: "Summarize", trigger: "manual" as const, paused: false, tasks: "off" as const, calendar: "off" as const },
    ] }
    await act(async () => push({ ...snapshot, id: sent.at(-1)!.id, waitingOn: [{ id: "support", title: "Login", at: 1, detail: "Check for a reply." }] }))
    click("Resolve")
    const resolving = sent.at(-1)!
    expect(resolving).toMatchObject({ type: "bots.change", command: { op: "resolve", thread: "support" } })
    click("Writer")
    click("Stop")
    const stopping = sent.at(-1)!
    expect(stopping).toMatchObject({ type: "bots.change", command: { op: "stop", run: "job" } })
    expect(sent.some((m) => ["request", "feed.draft", "feed.act", "feed.send"].includes(m.type))).toBe(false)
    await act(async () => {
      push({ ...snapshot, id: resolving.id, revision: 2, waitingOn: [] })
      push({ ...snapshot, id: stopping.id, revision: 3, history: [{ ...job, state: "stopped" }] })
    })
    expect(host.textContent).toContain("stopped")
    expect(client.state.waitingOn).toEqual([])
  } finally {
    act(() => root.unmount())
    client.dispose()
  }
})

it("says Connecting before the first connection, and lets another Mac's waiting bot be declined but not allowed", async () => {
  const sent: Outbound[] = []
  let push: (message: Inbound) => void = () => {}
  const client = new RemyClient({ send: (m) => sent.push(m), subscribe: (listener) => { push = listener; return () => {} } })
  const host = document.body.appendChild(document.createElement("div"))
  const root = createRoot(host)
  client.start()
  const named = (text: string) => [...host.querySelectorAll("button")].find((b) => b.textContent?.includes(text))
  try {
    await act(async () => root.render(<RemyProvider client={client}><BotsView /></RemyProvider>))
    act(() => named("Follow-ups")!.click())
    expect(host.textContent).toContain("Connecting…")
    expect(host.textContent).not.toContain("Offline")
    await act(async () => { push({ type: "features", types: ["bots.v1"] }); push({ type: "connection", state: "online" }) })
    await act(async () => push({ type: "bots", revision: 1, tracking: false, id: sent.filter((m) => m.type.startsWith("bots.")).at(-1)!.id!, history: [
      { id: "job", bot: "planner", request: "Plan tomorrow", at: 1, state: "waiting", elsewhere: true },
    ], bots: [
      { name: "Day planner", id: "planner", version: 1, avatar: 1, instructions: "Plan my day", trigger: "manual", paused: false, tasks: "ask", calendar: "off" },
    ] }))
    act(() => named("Day planner")!.click())
    expect(host.textContent).toContain("Asked on your other Mac. Allow it there, or decline it here.")
    expect(named("Allow once")).toBeUndefined()
    act(() => named("Decline")!.click())
    expect(sent.at(-1)).toMatchObject({ type: "bots.change", command: { op: "stop", run: "job" } })
  } finally {
    act(() => root.unmount())
    host.remove()
    client.dispose()
  }
})
