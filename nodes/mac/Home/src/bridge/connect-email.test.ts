import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { needsEmail } from "@/components/needs-you"
import { MockBrain } from "./mock"
import type { ConnectedApp, Inbound, Outbound, Settings } from "./types"

beforeEach(() => vi.useFakeTimers().setSystemTime(Date.UTC(2026, 11, 10, 17)))
afterEach(() => vi.useRealTimers())

const settings = (connect_email?: boolean): Settings => ({ hotkey: "⌃⌥Space", apps: [], connect_email })
const app = (slug: string, status: ConnectedApp["status"] = "connected"): ConnectedApp => ({ slug, name: slug, status })

function fixture() {
  const brain = new MockBrain()
  const received: Inbound[] = []
  brain.subscribe((message) => received.push(message))
  const send = async (message: Outbound, wait = 500) => {
    await brain.send(message)
    await vi.advanceTimersByTimeAsync(wait)
  }
  const last = <T extends Inbound["type"]>(type: T) => received.filter((message): message is Extract<Inbound, { type: T }> => message.type === type).at(-1)
  return { brain, send, last }
}

it("leads Home with Connect your email only after first run skipped it, until a mail app connects", () => {
  expect(needsEmail(settings(true), [])).toBe(true)
  expect(needsEmail(settings(true), [app("slack")])).toBe(true)
  expect(needsEmail(settings(true), [app("gmail", "needs_auth")])).toBe(true)
  expect(needsEmail(settings(true), [app("gmail")])).toBe(false)
  expect(needsEmail(settings(true), [app("outlook")])).toBe(false)
  expect(needsEmail(settings(false), [])).toBe(false)
  expect(needsEmail(settings(), [])).toBe(false)
  expect(needsEmail(null, [])).toBe(false)
})

it("the preview's skipped email shows the card, and connecting Gmail from it takes it away", async () => {
  const { brain, send, last } = fixture()
  brain.emailSkipped()
  await vi.advanceTimersByTimeAsync(10)
  expect(last("settings")!.settings.connect_email).toBe(true)
  expect(last("confirm.cleared")).toMatchObject({ id: "c-alex" })
  expect(needsEmail(last("settings")!.settings, last("apps")!.apps)).toBe(true)
  await send({ type: "apps.connect", id: "connect-gmail", slug: "gmail" }, 3000)
  expect(last("apps.connect")).toMatchObject({ id: "connect-gmail", url: expect.stringContaining("gmail") })
  expect(needsEmail(last("settings")!.settings, last("apps")!.apps)).toBe(false)
})

it("keeps Skip visible if the prototype opens email before its first apps list arrives", async () => {
  const { brain, send, last } = fixture()
  await send({ type: "apps.list", id: "opening" }, 10)
  brain.emailSkipped()
  await vi.advanceTimersByTimeAsync(500)
  expect(needsEmail(last("settings")!.settings, last("apps")!.apps)).toBe(true)
})

it("mutes and unmutes rule ids in one suggestions.settings change, as first run's picker sends it", async () => {
  const { send, last } = fixture()
  await send({ type: "suggestions.settings", id: "pick", mute: ["gmail.delivery", "calendar.rsvp"], kinds: { brief: false } })
  expect(last("suggestions.settings")!.muted.map((m) => m.id)).toEqual(expect.arrayContaining(["gmail.delivery", "calendar.rsvp"]))
  expect(last("suggestions.settings")!.kinds.brief).toBe(false)
  await send({ type: "suggestions.settings", id: "pick-2", unmute: ["calendar.rsvp"] })
  const muted = last("suggestions.settings")!.muted.map((m) => m.id)
  expect(muted).toContain("gmail.delivery")
  expect(muted).not.toContain("calendar.rsvp")
})
