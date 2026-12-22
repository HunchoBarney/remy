import { describe, expect, it } from "vitest"
import { RemyClient } from "./client"
import type { Bridge, Inbound, Outbound, ScanFrame } from "./types"
import { scanCopy, scanShown } from "@/components/proactive"

function harness() {
  let push: (message: Inbound) => void = () => {}
  const outbound: Outbound[] = []
  const bridge: Bridge = { send: (message) => outbound.push(message), subscribe: (listener) => { push = listener; return () => {} } }
  const client = new RemyClient(bridge)
  client.start()
  return { client, push: (message: object) => push(message as Inbound), outbound }
}

const frame = (over: Partial<ScanFrame> = {}): ScanFrame => ({ scan: "a", source: "gmail", state: "running", read: 0, found: 0, window_days: 14, started_at: 1_000, connected_at: 900, deadline_at: 61_000, ...over })

describe("connection scan", () => {
  it("asks where the scan stands once the brain says it runs them, and keeps the newest scan", () => {
    const { client, push, outbound } = harness()
    expect(outbound.some((m) => m.type === "scan.status")).toBe(false)
    push({ type: "features", types: ["scan.connect"] })
    const status = outbound.filter((m) => m.type === "scan.status")
    expect(status).toHaveLength(1)
    push({ type: "scan", id: status[0].id, ...frame({ scan: "new", started_at: 2_000 }) })
    expect(client.state.scan).toEqual(frame({ scan: "new", started_at: 2_000 }))
    push({ type: "scan", ...frame({ scan: "old", state: "failed", started_at: 1_000 }) })
    expect(client.state.scan?.scan).toBe("new")
    push({ type: "scan", ...frame({ scan: "new", state: "done", read: 40, found: 3, started_at: 2_000, found_by: { travel: 1 } }) })
    expect(client.state.scan).toMatchObject({ state: "done", found: 3, found_by: { travel: 1 } })
  })

  it("retries only a retryable scan, and shows the brain's refusal", () => {
    const { client, push, outbound } = harness()
    push({ type: "scan", ...frame({ state: "done" }) })
    client.retryScan()
    expect(outbound.some((m) => m.type === "scan.retry")).toBe(false)
    push({ type: "scan", ...frame({ state: "partial", read: 12, retry: true }) })
    client.retryScan()
    const retry = outbound.at(-1)!
    expect(retry).toMatchObject({ type: "scan.retry", scan: "a" })
    push({ type: "error", id: retry.id, error: "That scan is no longer available. Reconnect the app to try again." })
    expect(client.state.errors.scan).toContain("no longer available")
  })

  it("sends one retry for a double press, and allows another once the brain answers", () => {
    const { client, push, outbound } = harness()
    push({ type: "scan", ...frame({ state: "failed", retry: true }) })
    client.retryScan()
    client.retryScan()
    const retries = outbound.filter((m) => m.type === "scan.retry")
    expect(retries).toHaveLength(1)
    push({ type: "error", id: retries[0].id, error: "Remy couldn't reach your Mac. Try again in a moment." })
    client.retryScan()
    expect(outbound.filter((m) => m.type === "scan.retry")).toHaveLength(2)
  })

  it("drops a scan the brain no longer holds, such as after its app is disconnected mid-scan", () => {
    const { client, push, outbound } = harness()
    push({ type: "features", types: ["scan.connect"] })
    push({ type: "scan", ...frame() })
    push({ type: "apps", id: "ui-disconnect", apps: [] })
    const status = outbound.filter((m) => m.type === "scan.status")
    expect(status).toHaveLength(2)
    push({ type: "ok", id: "someone-else" })
    expect(client.state.scan?.state).toBe("running")
    push({ type: "ok", id: status[1].id })
    expect(client.state.scan).toBeNull()
  })

  it("runs a scan that failed with the mail once more by itself when that mailbox reads again", () => {
    const { client, push, outbound } = harness()
    const retries = () => outbound.filter((m) => m.type === "scan.retry")
    push({ type: "scan", ...frame({ state: "failed", retry: true, connection_key: "a" }) })
    push({ type: "feed", items: [], checks: [{ slug: "gmail", key: "a", status: "failed", checked_at: 1 }] })
    push({ type: "feed", items: [], checks: [{ slug: "gmail", key: "b", status: "ok", checked_at: 1 }] })
    expect(retries()).toHaveLength(0)
    push({ type: "feed", items: [], checks: [{ slug: "gmail", key: "a", status: "ok", checked_at: 2 }] })
    expect(retries()).toHaveLength(1)
    push({ type: "error", id: retries()[0].id, error: "No." })
    push({ type: "scan", ...frame({ scan: "b", state: "failed", retry: true, connection_key: "a", started_at: 2_000 }) })
    push({ type: "feed", items: [], checks: [{ slug: "gmail", key: "a", status: "ok", checked_at: 3 }] })
    expect(retries()).toHaveLength(1)
    expect(client.state.errors.scan).toBeUndefined()
  })

  it("says nothing needs him only when no mail is waiting, and offers no retry for a full read", () => {
    expect(scanCopy(frame({ state: "done", read: 7 }), true)).toEqual({ title: "Looked through your last 14 days of email", detail: "Read 7 emails. Remy keeps watching for new ones." })
    expect(scanCopy(frame({ state: "partial", read: 2000 })).detail).toBe("Read 2000 emails, as many as Remy reads at once.")
    expect(scanCopy(frame({ state: "partial", read: 131, retry: true })).detail).toBe("Stopped after 131 emails.")
  })

  it("says honestly what came of the scan, and leaves found offers to speak for themselves", () => {
    const now = 1_000 + 60_000
    expect(scanShown(null, now)).toBe(false)
    expect(scanShown(frame(), now + 3 * 86_400_000)).toBe(true)
    expect(scanShown(frame({ state: "done", found: 3 }), now)).toBe(false)
    expect(scanShown(frame({ state: "done", found: 0 }), now)).toBe(true)
    expect(scanShown(frame({ state: "failed", retry: true }), now)).toBe(true)
    expect(scanShown(frame({ state: "partial" }), now + 2 * 86_400_000)).toBe(false)
    expect(scanCopy(frame({ read: 1 }))).toEqual({ title: "Looking through your last 14 days of email…", detail: "1 email read" })
    expect(scanCopy(frame({ read: 40, found: 2 })).detail).toBe("40 emails read, 2 worth a look")
    expect(scanCopy(frame({ state: "done", read: 148 })).title).toBe("Nothing needs you from your last 14 days of email yet")
    expect(scanCopy(frame({ source: "googlecalendar", window_days: 30, state: "partial", read: 9, found: 1 }))).toEqual({ title: "Only part of your next 30 days of calendar was checked", detail: "Stopped after 9 events, 1 worth a look." })
    expect(scanCopy(frame({ state: "failed" })).detail).toBe("Nothing was changed in your accounts.")
  })
})
