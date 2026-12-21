import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { RemyClient } from "./client"
import { PHONE_ANSWER_MS } from "./phone"
import type { Inbound, Outbound, Phone, PhoneCall } from "./types"

const call = (extra: Partial<PhoneCall> = {}): PhoneCall => ({ id: "c1", direction: "out", kind: "business", who: "Juniper Room", number: "+14155550142", action: "shown-1", state: "asking", at: 1_000, ...extra })
const phone = (extra: Partial<Phone> = {}): Phone => ({ number: "+14155550100", owner_number: "+14155550134", pin_set: true, quiet: { from: "22:00", to: "08:00" }, call_me: true, other_phones: false, calls_for_you: true, day_minutes: 60, used_minutes: 0, calls: [], requests: [], ...extra })

let clients: RemyClient[] = []
beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { clients.splice(0).forEach((c) => c.dispose()); vi.useRealTimers() })

function connect(features = ["phone.v1"], start?: Phone) {
  const sent: Outbound[] = []
  let push: (message: Inbound) => void = () => {}
  const client = new RemyClient({ send: (m) => sent.push(m), subscribe: (l) => { push = l; return () => {} } })
  clients.push(client)
  client.start()
  push({ type: "features", types: features })
  push({ type: "connection", state: "online" })
  const of = <T extends Outbound["type"]>(type: T) => sent.filter((m): m is Extract<Outbound, { type: T }> => m.type === type)
  const load = (value: Phone) => push({ type: "phone", id: of("phone.get").at(-1)!.id, phone: value })
  if (start) load(start)
  return { client, line: client.phone, push: (m: object) => push(m as Inbound), of, load, state: () => client.phone.snapshot() }
}

describe("the phone line", () => {
  it("asks for nothing without phone.v1, and once it has one asks on every connection", () => {
    expect(connect([]).of("phone.get")).toHaveLength(0)
    const { of, push } = connect()
    expect(of("phone.get")).toHaveLength(1)
    push({ type: "connection", state: "offline" })
    push({ type: "connection", state: "online" })
    expect(of("phone.get")).toHaveLength(2)
  })

  it("sends a double press once, with the action hash that was shown", async () => {
    const { line, of, push, state } = connect(undefined, phone({ calls: [call()] }))
    const first = line.answer(call(), true)
    expect(await line.answer(call(), true)).toBe(false)
    expect(of("phone.call.answer")).toEqual([{ type: "phone.call.answer", id: expect.any(String), call: "c1", yes: true, action: "shown-1" }])
    expect(state().busy["call-c1"]).toBe(true)
    push({ type: "phone.call", id: of("phone.call.answer")[0].id, call: call({ state: "dialing" }) })
    expect(await first).toBe(true)
    expect(state().busy).toEqual({})
    expect(state().phone!.calls[0].state).toBe("dialing")
  })

  it("reads the line again when a call ends, so the minutes used today are current, and only once", () => {
    const { of, push, load, state } = connect(undefined, phone({ calls: [call({ state: "live" })] }))
    push({ type: "phone.call", call: call({ state: "done", seconds: 180 }) })
    push({ type: "phone.call", call: call({ state: "done", seconds: 180, summary: "They have a table." }) })
    expect(of("phone.get")).toHaveLength(2)
    load(phone({ calls: [call({ state: "done", seconds: 180, summary: "They have a table." })], used_minutes: 3 }))
    expect(state().phone!.used_minutes).toBe(3)
  })

  it("carries consent only with a yes he ticked", () => {
    const { line, of } = connect(undefined, phone({ calls: [call(), call({ id: "c2" }), call({ id: "c3" })] }))
    void line.answer(call(), true, true)
    void line.answer(call({ id: "c2" }), true)
    void line.answer(call({ id: "c3" }), false, true)
    expect(of("phone.call.answer").map((m) => "consent" in m)).toEqual([true, false, false])
  })

  it.each([["changed", "This call's details changed. Check them again."], ["need_consent", "Tick the box first."], ["gone", "That call is no longer waiting."], ["busy", "Remy is already on another call."], ["some_new_code", "Remy couldn't do that. Try again in a minute."]])("says %s in plain words", async (error, text) => {
    const { line, of, push, state } = connect(undefined, phone({ calls: [call()] }))
    const answered = line.answer(call(), true)
    push({ type: "error", id: of("phone.call.answer")[0].id, error })
    expect(await answered).toBe(false)
    expect(state().errors["call-c1"]).toBe(text)
    expect(of("phone.get")).toHaveLength(error === "changed" || error === "gone" ? 2 : 1)
  })

  it("keeps the PIN out of its state, the rest of Home and the saved Home", async () => {
    const { client, line, of, push, state } = connect(undefined, phone({ pin_set: false }))
    const saved = line.save({ pin: "274915" })
    expect(of("phone.set")[0].changes).toEqual({ pin: "274915" })
    const everywhere = () => JSON.stringify([state(), client.state]) + JSON.stringify(Object.values(line).map((v) => v instanceof Map ? [...v].map(([k, x]) => [k, { ...x, timer: 0 }]) : v instanceof Set ? [...v] : typeof v === "function" ? "" : v))
    expect(everywhere()).not.toContain("274915")
    push({ type: "error", id: of("phone.set")[0].id, error: "weak_pin" })
    expect(await saved).toBe(false)
    expect(state().errors["set-pin"]).toBe("That PIN is too easy to guess. Pick another.")
    expect(everywhere()).not.toContain("274915")
  })

  it("never lets an older frame undo a call that moved on", () => {
    const { push, load, line, state } = connect(undefined, phone({ calls: [call({ state: "live" })] }))
    push({ type: "phone.call", call: call({ state: "asking" }) })
    expect(state().phone!.calls[0].state).toBe("live")
    line.load()
    load(phone({ calls: [call({ state: "dialing" })] }))
    expect(state().phone!.calls[0].state).toBe("live")
    push({ type: "phone.call", call: call({ state: "done", summary: "Booked" }) })
    expect(state().phone!.calls[0]).toMatchObject({ state: "done", summary: "Booked" })
  })

  it("says when an answer never comes, ignores it when it's late, and drops the warning once the call moves on", async () => {
    const { line, of, push, load, state } = connect(undefined, phone({ calls: [call()] }))
    const answered = line.answer(call(), true)
    await vi.advanceTimersByTimeAsync(PHONE_ANSWER_MS)
    expect(await answered).toBe(false)
    expect(state().errors["call-c1"]).toBe("Remy didn't confirm that. Check before trying again.")
    push({ type: "error", id: of("phone.call.answer")[0].id, error: "gone" })
    expect(state().errors["call-c1"]).toBe("Remy didn't confirm that. Check before trying again.")
    load(phone({ calls: [call()] }))
    expect(state().errors["call-c1"]).toBeDefined()
    push({ type: "phone.call", call: call({ state: "dialing" }) })
    expect(state().errors).toEqual({})
  })

  it("ignores settings that answer a request it gave up on", async () => {
    const { line, of, push, state } = connect(undefined, phone())
    void line.save({ day_minutes: 30 })
    await vi.advanceTimersByTimeAsync(PHONE_ANSWER_MS)
    push({ type: "phone", phone: phone({ day_minutes: 90 }) })
    push({ type: "phone", id: of("phone.set")[0].id, phone: phone({ day_minutes: 30 }) })
    expect(state().phone!.day_minutes).toBe(90)
  })

  it("frees every button when the connection drops, and takes a press again after it returns", async () => {
    const { line, of, push, state } = connect(undefined, phone({ calls: [call()] }))
    const answered = line.answer(call(), true)
    push({ type: "connection", state: "offline" })
    expect(await answered).toBe(false)
    expect(state().busy).toEqual({})
    expect(state().errors["call-c1"]).toBe("The connection dropped before Remy confirmed that.")
    push({ type: "connection", state: "online" })
    void line.answer(call(), true)
    expect(of("phone.call.answer")).toHaveLength(2)
  })

  it("keeps a deleted call and an answered request gone, even from an older list", () => {
    const request = { id: "r1", call: "c1", prompt: "Send it", kind: "send" as const, expires_at: Date.now() + 60_000 }
    const before = phone({ calls: [call({ state: "done" })], requests: [request] })
    const { line, of, push, state } = connect(undefined, before)
    void line.remove("c1")
    void line.decide(request, false)
    expect(of("phone.request.answer")[0]).toMatchObject({ request: "r1", yes: false })
    push({ type: "ok", id: of("phone.call.delete")[0].id })
    push({ type: "phone", id: of("phone.request.answer")[0].id, phone: before })
    push({ type: "phone", phone: before })
    expect(state().phone).toMatchObject({ calls: [], requests: [] })
  })

  it("forgets everything when it's cleared for another account", () => {
    const { line, state } = connect(undefined, phone({ calls: [call()] }))
    line.typing.set("q", "half an answer")
    line.clear()
    expect(state()).toEqual({ phone: null, detail: null, busy: {}, errors: {}, dismissed: [] })
    expect(line.typing.size).toBe(0)
  })
})
