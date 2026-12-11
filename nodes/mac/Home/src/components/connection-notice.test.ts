import { describe, expect, it } from "vitest"
import type { ConnectedApp } from "@/bridge/types"
import { brokenTitle, emptyReason, retrying, stopped, stoppedConnections } from "./connection-notice"

const at = (h: number, m: number, dayOffset = 0) => new Date(2026, 11, 10 + dayOffset, h, m).getTime()
const now = at(14, 0)
const app = (slug: string, name: string, status: ConnectedApp["status"] = "connected", stopped_at?: number, more: Partial<ConnectedApp> = {}): ConnectedApp => ({ slug, name, status, ...(stopped_at !== undefined ? { stopped_at } : {}), ...more })
const one = (a: ConnectedApp) => stoppedConnections([a])[0]

describe("broken connection card", () => {
  it("says when the app stopped, today, yesterday or earlier", () => {
    expect(stopped(one(app("gmail", "Gmail", "needs_auth", at(9, 8))), now)).toBe("Gmail stopped at 9:08 AM")
    expect(stopped(one(app("gmail", "Gmail", "needs_auth", at(21, 30, -1))), now)).toBe("Gmail stopped yesterday at 9:30 PM")
    expect(stopped(one(app("gmail", "Gmail", "needs_auth", at(8, 0, -5))), now)).toBe("Gmail stopped on Dec 5")
  })

  it("names the cause when the time isn't known", () => {
    expect(stopped(one(app("slack", "Slack", "needs_auth")), now)).toBe("Slack signed Remy out")
    expect(stopped(one(app("slack", "Slack", "error")), now)).toBe("Slack's connection failed")
  })

  it("names the stopped account, including one lost while another still works", () => {
    expect(stopped(one(app("gmail", "Gmail", "needs_auth", at(9, 8), { lost: [{ account: "work@example.com" }] })), now)).toBe("Gmail (work@example.com) stopped at 9:08 AM")
    const kept = app("gmail", "Gmail", "connected", undefined, { account: "me@example.com", lost: [{ account: "old@example.com", stopped_at: at(9, 8) }] })
    expect(stoppedConnections([kept]).map((s) => stopped(s, now))).toEqual(["Gmail (old@example.com) stopped at 9:08 AM"])
    expect(stoppedConnections([app("slack", "Slack")])).toEqual([])
  })

  it("puts several connections in one headline", () => {
    const broken = stoppedConnections([app("gmail", "Gmail", "needs_auth"), app("slack", "Slack", "error"), app("github", "GitHub"), app("notion", "Notion", "needs_auth")])
    expect(brokenTitle(broken, now)).toBe("Gmail, Slack and Notion stopped working")
  })
})

describe("offline countdown", () => {
  it("counts down to the Mac's next try", () => {
    expect(retrying(10_000, 0)).toBe("Retrying in 10 s")
    expect(retrying(10_000, 9_200)).toBe("Retrying in 1 s")
    expect(retrying(10_000, 10_000)).toBe("Retrying now…")
    expect(retrying(null, 0)).toBe("Retrying on its own")
  })
})

describe("empty Home", () => {
  const base = { connection: "online", paused: false }
  it("says which apps Remy checked", () => {
    expect(emptyReason({ ...base, apps: [app("gmail", "Gmail"), app("slack", "Slack")] })).toBe("Nothing needs you in Gmail and Slack right now.")
    expect(emptyReason({ ...base, apps: ["a", "b", "c", "d"].map((s) => app(s, s.toUpperCase())) })).toBe("Nothing needs you in your 4 apps right now.")
  })

  it("says which apps it couldn't check and why", () => {
    expect(emptyReason({ ...base, apps: [app("slack", "Slack"), app("gmail", "Gmail", "needs_auth")] })).toBe("Nothing needs you in Slack right now. Gmail isn't checked until you reconnect.")
    expect(emptyReason({ ...base, apps: [app("gmail", "Gmail", "needs_auth")] })).toBe("Remy can't check Gmail until you reconnect.")
  })

  it("says when Remy is offline or paused", () => {
    expect(emptyReason({ ...base, connection: "offline", apps: [app("gmail", "Gmail")] })).toBe("Nothing new shows while Remy can't reach its servers.")
    expect(emptyReason({ ...base, paused: true, apps: [app("gmail", "Gmail")] })).toBe("Remy is paused, so it isn't checking your apps.")
  })
})
