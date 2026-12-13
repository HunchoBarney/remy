import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { RemyClient } from "./client"
import { MockBrain } from "./mock"
import type { Bridge, Inbound, Outbound } from "./types"

const now = Date.UTC(2026, 11, 10, 18)

beforeEach(() => vi.useFakeTimers().setSystemTime(now))
afterEach(() => vi.useRealTimers())

it("the preview's cleanup offer scans, asks once with its biggest senders, archives on yes and keeps an Undo", async () => {
  const brain = new MockBrain()
  const received: Inbound[] = []
  brain.subscribe((message) => received.push(message))
  await brain.send({ type: "suggestions.get", id: "s" })
  vi.advanceTimersByTime(1_000)
  const offer = received.flatMap((message) => message.type === "suggestions" ? message.suggestions : []).find((s) => s.rule?.id === "gmail.cleanup")!
  expect(offer.title).toBe("About 14,000 promotions and updates in your inbox")
  expect(offer.offer?.label).toBe("Review cleanup")

  await brain.send({ type: "suggestion.act", id: "accept", suggestion: offer.id, action: "accept" })
  vi.advanceTimersByTime(3_000)
  const steps = received.flatMap((message) => message.type === "run" && message.app === "Gmail" ? [message.step] : [])
  expect(steps).toContain("Scanning your full inbox: 7,500 of 15,900")
  expect(received.some((message) => message.type === "confirm")).toBe(false)
  vi.advanceTimersByTime(3_000)
  const confirm = received.find((message) => message.type === "confirm" && message.app === "Gmail")
  if (confirm?.type !== "confirm") throw new Error("no cleanup confirm")
  expect(confirm.breakdown?.[0]).toEqual({ label: "Facebook", count: 1152 })
  expect(confirm.prompt).toMatch(/Archive those 12,935 and mark them read\?$/)

  await brain.send({ type: "confirm.answer", id: confirm.id, yes: true })
  vi.advanceTimersByTime(1_000)
  const activity = received.filter((message) => message.type === "activity").at(-1)
  if (activity?.type !== "activity" || !("items" in activity)) throw new Error("no activity")
  expect(activity.items[0]).toMatchObject({ app: "gmail", text: "Archived and marked read 12,935 emails", undoable: true })
  const run = received.filter((message) => message.type === "run" && message.app === "Gmail").at(-1)
  if (run?.type !== "run") throw new Error("no run")
  expect(run).toMatchObject({ state: "done", changes: [{ app: "gmail", activity: activity.items[0].id }] })

  const item = activity.items[0]
  expect(item.run).toBe(run.id)
  await brain.send({ type: "run.review", id: "u1", run: item.run!, keep: false })
  vi.advanceTimersByTime(1_000)
  expect(received.find((message) => message.type === "ok" && message.id === "u1")).toBeTruthy()
  const after = received.filter((message) => message.type === "activity").at(-1)
  if (after?.type !== "activity" || !("items" in after)) throw new Error("no activity")
  expect(after.items.find((one) => one.id === item.id)).toMatchObject({ undone: true })

  await brain.send({ type: "run.review", id: "u2", run: item.run!, keep: false })
  vi.advanceTimersByTime(1_000)
  expect(received.find((message) => "id" in message && message.id === "u2")).toMatchObject({ type: "error" })
})

it("Activity's Undo takes a run's change back through run.review, and anything else through the Mac", async () => {
  let push: (message: Inbound) => void = () => {}
  const outbound: Outbound[] = []
  const bridge: Bridge = { send: (message) => outbound.push(message), subscribe: (listener) => { push = listener; return () => {} } }
  const client = new RemyClient(bridge)
  client.start()
  push({ type: "features", types: ["run.review"] })

  const undo = client.undo("a-cleanup", "r2")
  const asked = outbound.filter((m) => m.type === "run.review")
  expect(asked).toMatchObject([{ type: "run.review", run: "r2", keep: false }])
  push({ type: "ok", id: asked[0].id })
  expect(await undo).toMatchObject({ type: "ok" })

  const refused = client.undo("a-gone", "r3")
  const again = outbound.filter((m) => m.type === "run.review").at(-1)!
  push({ type: "error", id: again.id, error: "Remy can't undo that yet." })
  expect(await refused).toBeUndefined()
  expect(client.state.errors["undo-a-gone"]).toBe("Remy can't undo that yet.")

  void client.undo("mac-1")
  expect(outbound.at(-1)).toMatchObject({ type: "undo", activity: "mac-1" })
})

it("Activity's Undo on one of a run's changes takes back only that one, and the run card keeps an Undo for the rest", async () => {
  let push: (message: Inbound) => void = () => {}
  const outbound: Outbound[] = []
  const bridge: Bridge = { send: (message) => outbound.push(message), subscribe: (listener) => { push = listener; return () => {} } }
  const client = new RemyClient(bridge)
  client.start()
  push({ type: "features", types: ["run.review"] })
  push({ type: "run", id: "r5", title: "Two events", app: "Calendar", device: "Cloud", state: "done", changes: [{ app: "googlecalendar", text: "Added Lunch", activity: "a-1" }, { app: "googlecalendar", text: "Added Dentist", activity: "a-2" }] })

  const undo = client.undo("a-2", "r5")
  const asked = outbound.filter((m) => m.type === "run.review")
  expect(asked).toMatchObject([{ type: "run.review", run: "r5", keep: false, activity: "a-2" }])
  push({ type: "ok", id: asked[0].id })
  expect(await undo).toMatchObject({ type: "ok" })
  expect(client.state.runs.find((run) => run.id === "r5")?.changes).toEqual([{ app: "googlecalendar", text: "Added Lunch", activity: "a-1" }])

  const last = client.undo("a-1", "r5")
  push({ type: "ok", id: outbound.filter((m) => m.type === "run.review").at(-1)!.id })
  expect(await last).toMatchObject({ type: "ok" })
  expect(client.state.runs.find((run) => run.id === "r5")?.changes).toEqual([])
})

it("Activity's Undo on a receipt-backed request clears the run card the Mac keyed by its local request id, not the brain's server id", async () => {
  let push: (message: Inbound) => void = () => {}
  const outbound: Outbound[] = []
  const bridge: Bridge = { send: (message) => outbound.push(message), subscribe: (listener) => { push = listener; return () => {} } }
  const client = new RemyClient(bridge)
  client.start()
  push({ type: "features", types: ["run.review"] })
  push({ type: "run", id: "local-7", title: "Clean up inbox", app: "Gmail", device: "Cloud", state: "done", changes: [{ app: "gmail", text: "Archived 12,974 emails", activity: "a-cleanup" }, { app: "gmail", text: "Archived 40 old emails", activity: "a-old" }] })

  const first = client.undo("a-old", "srv-7")
  expect(outbound.filter((m) => m.type === "run.review")).toMatchObject([{ type: "run.review", run: "srv-7", keep: false, activity: "a-old" }])
  push({ type: "ok", id: outbound.filter((m) => m.type === "run.review").at(-1)!.id })
  expect(await first).toMatchObject({ type: "ok" })
  expect(client.state.runs.find((run) => run.id === "local-7")?.changes).toEqual([{ app: "gmail", text: "Archived 12,974 emails", activity: "a-cleanup" }])

  const last = client.undo("a-cleanup", "srv-7")
  push({ type: "ok", id: outbound.filter((m) => m.type === "run.review").at(-1)!.id })
  expect(await last).toMatchObject({ type: "ok" })
  expect(client.state.runs.find((run) => run.id === "local-7")?.changes).toEqual([])
})
