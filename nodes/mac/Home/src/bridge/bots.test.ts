import { describe, expect, it } from "vitest"
import { RemyClient } from "./client"
import type { Inbound, Outbound } from "./types"

function harness() {
  let push: (message: Inbound) => void = () => {}
  const sent: Outbound[] = []
  const client = new RemyClient({ send: (message) => sent.push(message), subscribe: (receive) => { push = receive; return () => {} } })
  client.start()
  push({ type: "connection", state: "online" })
  push({ type: "features", types: ["bots.v1"] })
  return { client, push, sent }
}

describe("specialist work", () => {
  const thread = { id: "thread", title: "Support", at: 1, detail: "Check the ticket." }
  it("keeps a resolved thread out of older feed replies", async () => {
    const { push, client, sent } = harness()
    const id = sent.find((m) => m.type === "feed.get")!.id
    push({ type: "feed", id, items: [], waitingOn: [thread], botRevision: 1 })
    expect(client.state.waitingOn).toEqual([thread])
    client.refreshFeed()
    const old = sent.at(-1)!.id
    const resolved = client.bots({ op: "resolve", thread: thread.id })
    push({ type: "bots", id: sent.at(-1)!.id, revision: 2, tracking: true, waitingOn: [], bots: [], history: [] })
    await resolved
    push({ type: "feed", id: old, items: [], waitingOn: [thread], botRevision: 1 })
    expect(client.state.waitingOn).toEqual([])
  })
  it("never brings another home's history back after sign out or queues duplicate runs", async () => {
    const { push, client, sent } = harness()
    const run = { op: "run", bot: "writer", version: 1 } as const
    const first = client.bots(run)
    await client.bots(run)
    expect(sent.filter((m) => m.type === "bots.change")).toHaveLength(1)
    push({ type: "snapshot.clear" })
    push({ type: "bots", id: sent.at(-1)!.id, revision: 2, bots: [], history: [], tracking: true, waitingOn: [thread] })
    await first
    expect(client.state.bots).toBeUndefined()
    expect(client.state.waitingOn).toBeUndefined()
  })
  it("drops Home A's late reply when Home B reuses the bot ID, and keeps state across a same-Home reconnect", async () => {
    const { push, client, sent } = harness()
    const generation = client.state.homeGeneration
    const writer = { id: "writer", name: "Writer", avatar: 1, version: 1, paused: false, instructions: "A's private routine", trigger: "manual" as const, tasks: "off" as const, calendar: "off" as const }
    const fromA = client.bots({ op: "run", bot: "writer", version: 1, request: "A's request" })
    const aId = sent.at(-1)!.id
    push({ type: "snapshot.clear" })
    expect(client.state.homeGeneration).not.toBe(generation)
    const inB = client.bots()
    push({ type: "bots", id: sent.at(-1)!.id, revision: 1, tracking: false, bots: [{ ...writer, instructions: "B's routine" }], history: [] })
    await inB
    push({ type: "bots", id: aId, revision: 9, tracking: true, bots: [writer], waitingOn: [thread],
      history: [{ id: "a", bot: "writer", at: 1, state: "done", request: "A's request", result: "A's answer" }] })
    expect(await fromA).toBeUndefined()
    expect(JSON.stringify(client.state)).not.toMatch(/A's (private|request|answer)/)
    expect(client.state.bots?.bots[0].instructions).toBe("B's routine")
    const reconnected = client.state.homeGeneration
    push({ type: "connection", state: "offline" })
    push({ type: "connection", state: "online" })
    expect(client.state.homeGeneration).toBe(reconnected)
    expect(client.state.bots?.bots[0].instructions).toBe("B's routine")
  })
})
