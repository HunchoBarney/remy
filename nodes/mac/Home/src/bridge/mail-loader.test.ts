import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { RemyState } from "./client"
import { MailDesk } from "./mail"
import { MailLoader } from "./mail-loader"

const home = (features: string[]) => ({ connection: "online", features, apps: [], loaded: { apps: true }, settings: null }) as unknown as RemyState

beforeEach(() => { vi.stubGlobal("requestIdleCallback", undefined); vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

it("leaves Mail out until the brain offers it, then fetches it once Home is idle", async () => {
  const mail = new MailLoader(vi.fn())
  mail.sync(home([]))
  await vi.advanceTimersByTimeAsync(5_000)
  expect(mail.desk).toBeUndefined()
  const heard = vi.fn()
  mail.subscribe(heard)
  mail.sync(home(["mail.v1"]))
  mail.sync(home(["mail.v1"]))
  expect(mail.desk).toBeUndefined()
  await vi.advanceTimersByTimeAsync(500)
  await vi.waitFor(() => expect(mail.desk).toBeInstanceOf(MailDesk))
  expect(mail.desk!.snapshot()).toMatchObject({ on: true, online: true })
  expect(heard).toHaveBeenCalledTimes(1)
})

it("keeps one store, whoever asks first, and gives it what Home already knew", async () => {
  const mail = new MailLoader(vi.fn())
  mail.sync(home(["mail.v1"]))
  const desk = mail.start(MailDesk)
  expect(desk.snapshot().on).toBe(true)
  expect(await mail.load()).toBe(desk)
  expect(mail.start(MailDesk)).toBe(desk)
})

it("takes late mail answers away from Home, and stays empty after signing out before it was fetched", () => {
  const mail = new MailLoader(vi.fn())
  expect(mail.receive({ type: "mail.outbox", items: [] })).toBe(true)
  expect(mail.receive({ type: "features", types: [] })).toBe(false)
  mail.clear()
  mail.sync(home(["mail.v1"]))
  expect(mail.start(MailDesk).snapshot().on).toBe(false)
})
