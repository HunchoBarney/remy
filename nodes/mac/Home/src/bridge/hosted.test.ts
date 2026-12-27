import { expect, it } from "vitest"
import { RemyClient } from "./client"
import type { Inbound, Outbound } from "./types"

it("only changes confirmed hosted settings, ignores older answers and forgets the last home", () => {
  let emit!: (message: Inbound) => void
  const sent: Outbound[] = []
  const client = new RemyClient({ send: (message) => sent.push(message), subscribe: (fn) => { emit = fn; return () => {} } })
  client.start()
  const requests = () => sent.filter((m) => m.type === "hosted.settings")
  const type = "hosted.settings"
  try {
    emit({ type: "connection", state: "online" })
    client.hostedAI()
    expect(requests()).toHaveLength(0)
    emit({ type: "features", types: [type] })
    client.hostedAI(true)
    expect(requests()).toHaveLength(0)
    client.hostedAI()
    emit({ type, id: requests()[0].id, paused: false, revision: 0 })
    client.hostedAI(true)
    client.hostedAI(true)
    expect(requests()).toHaveLength(2)
    expect(requests()[1]).toMatchObject({ paused: true, expect: 0 })
    expect(client.state.hosted?.paused).toBe(false)
    emit({ type, paused: true, revision: 1 })
    emit({ type, id: requests()[1].id, paused: false, revision: 0 })
    expect(client.state.hosted?.paused).toBe(true)
    expect(client.state.writing.hosted).toBe(false)
    client.hostedAI(false)
    expect(requests()[2]).toMatchObject({ paused: false, expect: 1 })
    emit({ type: "connection", state: "offline" })
    emit({ type, id: requests()[2].id, paused: false, revision: 2 })
    expect(client.state.hosted).toBeNull()
    emit({ type: "snapshot.clear" })
    expect(client.state.features).not.toContain(type)
  } finally {
    client.dispose()
  }
})
