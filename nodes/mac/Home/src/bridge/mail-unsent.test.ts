// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { MailAnswer, MailOut, MailRequest } from "@/lib/mail"
import { type Composer, MailDesk } from "./mail"
import type { ConnectedApp, Inbound } from "./types"
import { forgetWords, Words } from "./words"

vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), dismiss: vi.fn() }) }))

const NOW = Date.UTC(2026, 11, 21, 18)
type Sent = MailRequest & Record<string, any>
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve() }
const gmail = (...keys: string[]): ConnectedApp => ({ slug: "gmail", name: "Gmail", status: "connected", accounts: keys.map((key) => ({ key, account: key + "@example.com", status: "connected" })) })
const words: Composer = { key: "k1", kind: "new", account: "work", to: ["ana@example.com"], cc: [], bcc: [], subject: "Dinner", text: "Friday at seven?" }

beforeEach(() => { vi.useFakeTimers().setSystemTime(NOW) })
afterEach(() => { vi.useRealTimers(); localStorage.clear() })

/** Mail as a page opens it: nothing but what this Mac kept. */
function open(key = "home-a", mailboxes = ["work", "home"]) {
  const sent: Sent[] = []
  let kept = new Words(key)
  const desk = new MailDesk((message) => { sent.push(message as Sent) }, () => kept)
  const sync = (keys: string[]) => desk.sync({ connection: "online", features: ["mail.v1"], apps: [gmail(...keys)], loaded: { apps: true } as never, settings: null as never, mail: null, reading: [] })
  sync(mailboxes)
  return {
    desk, sent, sync, composers: () => desk.snapshot().composers,
    outbox: async (...items: Partial<MailOut>[]) => { await vi.advanceTimersByTimeAsync(5_000); desk.receive({ type: "mail.outbox", id: sent.filter((message) => message.type === "mail.outbox").at(-1)!.id, items: items.map((item) => ({ account: "work", state: "sent", at: NOW, ...item })) } as MailAnswer as Inbound); await flush() },
    signOut: () => { kept = forgetWords(); desk.clear() },
    of: (type: string) => sent.filter((message) => message.type === type),
  }
}

it("brings an unsent message back in its mailbox, and sends nothing by itself", async () => {
  open().desk.composer("k1", words)
  const next = open()
  expect(next.composers().k1).toMatchObject({ account: "work", to: words.to, subject: "Dinner", text: "Friday at seven?", touched: true })
  await vi.advanceTimersByTimeAsync(60_000)
  expect(next.of("mail.send")).toEqual([])
})

it("brings back half an address and what Remy's draft should say", () => {
  const { desk } = open()
  desk.composer("k1", { ...words, to: [], subject: "", text: "" })
  desk.composer("k1", { typing: { to: "ana@ex" } })
  desk.composer("k1", { note: "Say yes" })
  expect(open().composers().k1).toMatchObject({ typing: { to: "ana@ex" }, note: "Say yes" })
})

it("keeps nothing of a message he never wrote in or threw away", () => {
  const { desk } = open()
  desk.composer("k1", { ...words, to: [], subject: "", text: "" })
  desk.composer("k2", { ...words, key: "k2" })
  desk.discard("k2")
  expect(open().composers()).toEqual({})
})

it("puts a message on its way back in its box if the window closes first, and sends it again as the same one", async () => {
  const first = open()
  first.desk.composer("k1", words)
  first.desk.submit("k1")
  expect(first.composers()).toEqual({})
  const next = open()
  expect(next.composers().k1).toMatchObject({ text: words.text, pressed: "same" })
  expect(next.of("mail.send")).toEqual([])
  next.desk.submit("k1")
  await flush()
  expect(next.of("mail.send").at(-1)).toMatchObject({ compose: { key: "k1", text: words.text } })
})

it("sends it as a new one when he changed it", async () => {
  const first = open()
  first.desk.composer("k1", words)
  first.desk.submit("k1")
  const next = open()
  next.desk.composer("k1", { text: "Saturday?", touched: true })
  next.desk.submit("k1")
  await flush()
  const { compose } = next.of("mail.send").at(-1)!
  expect(compose.text).toBe("Saturday?")
  expect(compose.key).not.toBe("k1")
})

it("takes it out of its box once the brain says it arrived, but not words he has changed since", async () => {
  const first = open()
  first.desk.composer("k1", words)
  first.desk.submit("k1")
  const next = open()
  await next.outbox({ key: "k1" })
  expect(next.composers()).toEqual({})
  expect(open().composers()).toEqual({})

  first.desk.composer("k2", { ...words, key: "k2" })
  first.desk.submit("k2")
  const changed = open()
  changed.desk.composer("k2", { text: "Saturday?", touched: true })
  await changed.outbox({ key: "k2" })
  expect(changed.composers().k2.text).toBe("Saturday?")
})

it("says which files never finished attaching", () => {
  open().desk.composer("k1", { ...words, files: [{ id: "a", name: "a.pdf", mime: "application/pdf", size: 3, key: "up-a" }, { id: "b", name: "b.pdf", mime: "application/pdf", size: 3, sent: 1 }] as Composer["files"] })
  expect(open().composers().k1.files).toEqual([
    { id: "a", name: "a.pdf", mime: "application/pdf", size: 3, key: "up-a" },
    { id: "b", name: "b.pdf", mime: "application/pdf", size: 3, error: "Remy closed before it was attached" },
  ])
})

it("never shows them to another home, after sign-out, or once the mailbox is gone", () => {
  open().desk.composer("k1", words)
  expect(open("home-b").composers()).toEqual({})
  localStorage.clear()

  const out = open()
  out.desk.composer("k1", words)
  out.signOut()
  expect(out.composers()).toEqual({})
  expect(open().composers()).toEqual({})

  open().desk.composer("k1", words)
  const next = open()
  next.sync(["home"])
  expect(next.composers()).toEqual({})
  expect(open().composers()).toEqual({})
})
