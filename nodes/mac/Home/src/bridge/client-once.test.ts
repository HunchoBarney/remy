import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { RemyClient } from "./client"
import type { Bridge, Inbound, Outbound } from "./types"

function harness() {
  let push: (message: Inbound) => void = () => {}
  const outbound: Outbound[] = []
  const bridge: Bridge = { send: (message) => outbound.push(message), subscribe: (listener) => { push = listener; return () => {} } }
  const client = new RemyClient(bridge)
  client.start()
  return { client, push: (message: object) => push(message as Inbound), outbound }
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe("one press, one action (KAR-502)", () => {
  it("answers a yes card once, even when it is pressed twice", () => {
    const { client, push, outbound } = harness()
    client.answerConfirm("c-pay", true)
    client.answerConfirm("c-pay", true)
    client.answerConfirm("c-pay", false)
    expect(outbound.filter((m) => m.type === "confirm.answer")).toEqual([{ type: "confirm.answer", id: "c-pay", yes: true }])
    expect(client.state.writing["confirm-c-pay"]).toBe(true)
    push({ type: "confirm.cleared", id: "c-pay", outcome: "yes" })
    expect(client.state.writing["confirm-c-pay"]).toBe(false)
  })

  it("never reports a cleared yes card as unanswered", () => {
    const { client, push } = harness()
    client.answerConfirm("c-send", false)
    push({ type: "confirm.cleared", id: "c-send", outcome: "no" })
    vi.advanceTimersByTime(16_000)
    expect(client.state.errors["confirm-c-send"]).toBeUndefined()
  })

  it("lets a yes card be answered again after an error", () => {
    const { client, push, outbound } = harness()
    client.answerConfirm("c-del", true)
    push({ type: "error", id: "c-del", error: "Remy couldn't reach your Mac. Try again in a moment." })
    expect(client.state.writing["confirm-c-del"]).toBe(false)
    expect(client.state.errors["confirm-c-del"]).toContain("couldn't reach")
    client.answerConfirm("c-del", true)
    expect(outbound.filter((m) => m.type === "confirm.answer")).toHaveLength(2)
  })

  it("stops a run once per press until the Mac answers, and frees Stop after a timeout", () => {
    const { client, push, outbound } = harness()
    client.stopRun("run-1")
    client.stopRun("run-1")
    client.stopRun()
    client.stopRun()
    const stops = outbound.filter((m) => m.type === "stop")
    expect(stops).toMatchObject([{ type: "stop", run: "run-1" }, { type: "stop" }])
    expect(client.state.writing["run-run-1"]).toBe(true)
    push({ type: "ok", id: stops[0].id })
    expect(client.state.writing["run-run-1"]).toBe(false)
    vi.advanceTimersByTime(16_000)
    expect(client.state.writing["stop-all"]).toBe(false)
    client.stopRun()
    expect(outbound.filter((m) => m.type === "stop")).toHaveLength(3)
  })

  it("dismisses an offer once per press until the brain answers", () => {
    const { client, push, outbound } = harness()
    client.actOnSuggestion("s-1", "dismiss")
    client.actOnSuggestion("s-1", "dismiss")
    const acts = outbound.filter((m) => m.type === "suggestion.act")
    expect(acts).toMatchObject([{ type: "suggestion.act", suggestion: "s-1", action: "dismiss" }])
    push({ type: "suggestions", id: acts[0].id, suggestions: [] })
    expect(client.state.writing["suggestion-s-1"]).toBe(false)
  })
})

describe("answers before claims (KAR-502 round 2)", () => {
  it("resolves Stop everything only on the Mac's ok, and not at all while one is in flight", async () => {
    const { client, push, outbound } = harness()
    const first = client.stopRun()
    expect(await client.stopRun()).toBeUndefined()
    push({ type: "ok", id: outbound.filter((m) => m.type === "stop")[0].id })
    expect(await first).toMatchObject({ type: "ok" })
  })

  it("only reports an undo once it's confirmed, and sends one per press", async () => {
    const { client, push, outbound } = harness()
    const undo = client.undo("a-1")
    void client.undo("a-1")
    const sent = outbound.filter((m) => m.type === "undo")
    expect(sent).toHaveLength(1)
    push({ type: "error", id: sent[0].id, error: "Remy can't undo that yet." })
    expect(await undo).toBeUndefined()
    expect(client.state.errors["undo-a-1"]).toBe("Remy can't undo that yet.")
  })
})
