// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { toast } from "sonner"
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
function open(key = "home-a", mailboxes = ["work", "home"], cached = false) {
  const sent: Sent[] = []
  let kept = new Words(key)
  const desk = new MailDesk((message) => { sent.push(message as Sent) }, () => kept)
  const sync = (keys: string[], stale = {}) => desk.sync({ stale, connection: "online", features: ["mail.v1", "gmail.review.v1"], apps: [gmail(...keys)], loaded: { apps: true } as never, settings: null as never, mail: null, reading: [] })
  sync(mailboxes, cached ? { apps: NOW } : {})
  const submit = async (key: string) => {
    const compose = desk.forReview(desk.snapshot().composers[key], key)
    const checking = desk.reviewReply(compose)
    const { id } = sent.filter((frame) => frame.type === "mail.review").at(-1)!
    desk.receive({ type: "mail.review", id, review: { ticket: crypto.randomUUID(), from: "me@example.com", to: compose.to, messages: [{ id: "a-1", from: "ana@example.com", text: "Dinner?", at: NOW, sent: false }] } })
    desk.submit(key, { compose, ticket: (await checking).ticket })
  }
  return { submit,
    desk, sent, sync, composers: () => desk.snapshot().composers,
    outbox: async (spent: string[] | undefined, ...items: Partial<MailOut>[]) => { await vi.advanceTimersByTimeAsync(5_000); desk.receive({ type: "mail.outbox", id: sent.filter((message) => message.type === "mail.outbox").at(-1)!.id, items: items.map((item) => ({ account: "work", state: "sent", at: NOW, ...item })), spent } as MailAnswer as Inbound); await flush() },
    say: async (type: string, answer: object) => { desk.receive({ id: sent.filter((message) => message.type === type).at(-1)!.id, ...answer } as Inbound); await flush() },
    signOut: () => { kept = forgetWords(kept); desk.clear() },
    of: (type: string) => sent.filter((message) => message.type === type),
  }
}

it.each([false, true])("doesn't save restored words on cached Apps alone (stopped: %s)", async (stopped) => {
  new Words("home-a").set("mail:k1", { ...words, draft: "d1", opened: "m1", touched: true })
  const next = open("home-a", ["work"], true)
  await vi.advanceTimersByTimeAsync(2_000)
  expect(next.of("mail.draft.save")).toEqual([])
  expect(next.composers().k1).toMatchObject({ account: "work", draft: "d1", touched: true, text: words.text })
  if (stopped) {
    const app = gmail("work")
    app.accounts![0].status = "needs_auth"
    next.desk.sync({ connection: "online", features: ["mail.v1"], apps: [app], loaded: { apps: true } as never, settings: null as never })
    next.sync(["work"])
    await vi.advanceTimersByTimeAsync(2_000)
    expect(next.of("mail.draft.save")).toEqual([])
    await next.say("mail.accounts", { type: "mail.accounts", accounts: [{ key: "work", labels: [] }] })
  } else next.sync(["work"])
  await vi.advanceTimersByTimeAsync(2_000)
  expect(next.of("mail.draft.save")).toMatchObject([{ compose: { account: "work", draft: "d1", opened: "m1", text: words.text } }])
})

it("does not grant an ID-only restored draft update authority when Apps refreshes", async () => {
  new Words("home-a").set("mail:k1", { ...words, draft: "d1", touched: true })
  const next = open("home-a", ["work"], true)
  await vi.advanceTimersByTimeAsync(2_000)
  expect(next.of("mail.draft.save")).toEqual([])
  next.sync(["work"])
  await vi.advanceTimersByTimeAsync(2_000)
  const saves = next.of("mail.draft.save")
  expect(saves).toMatchObject([{ compose: { account: "work", text: words.text } }])
  expect(saves[0].compose.draft).toBeUndefined()
  expect(saves[0].compose.opened).toBeUndefined()
  expect(next.of("mail.draft.discard")).toEqual([])
})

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

it("brings a reply held for a newer message back held, whether the window closed before or after he was told, and never sends it by itself", async () => {
  const reply: Composer = { ...words, kind: "reply", thread: "a", shown: ["a-1"] }
  const compose = { key: "k1", account: "work", to: words.to, subject: words.subject, text: words.text, thread: "a", shown: ["a-1"] }
  const held = { key: "k1", state: "failed" as const, thread: "a", error: "Priya wrote after you opened this", compose }
  for (const scenario of ["before he was told", "after"]) {
    const first = open(scenario)
    first.desk.composer("k1", reply)
    await first.submit("k1")
    if (scenario === "after") await first.outbox([], held)
    const next = open(scenario)
    await next.outbox([], held)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(next.composers()).toEqual({})
    expect(next.desk.snapshot().outbox).toMatchObject([{ key: "k1", state: "failed", error: "Priya wrote after you opened this" }])
    next.desk.sendAgain("k1")
    next.desk.go({ account: "work", id: "a" })
    const message = { id: "a-1", labels: ["INBOX"], from: { name: "Priya", email: "priya@example.com" }, to: [], cc: [], at: NOW, snippet: "", files: [] }
    await next.say("mail.thread", { type: "mail.thread", thread: { account: "work", id: "a", subject: words.subject, labels: ["INBOX"], messages: [message, { ...message, id: "a-2" }], seen: ["a-1", "a-2"] } })
    expect(next.of("mail.send")).toEqual([])
    expect(next.of("mail.submit")).toEqual([])
    const [writer] = Object.values(next.composers())
    await next.submit(writer.key)
    expect(next.of("mail.submit")).toMatchObject([{ compose: { key: writer.key, text: words.text, shown: ["a-1", "a-2"] } }])
  }
})

it("says what was on screen when he began a reply that comes back in its box", async () => {
  const first = open()
  first.desk.composer("k1", { ...words, kind: "reply", thread: "a", shown: ["a-1"] })
  await first.submit("k1")
  const next = open()
  expect(next.of("mail.send")).toEqual([])
  expect(next.of("mail.submit")).toEqual([])
  await next.submit("k1")
  await flush()
  expect(next.of("mail.submit").at(-1)).toMatchObject({ compose: { key: "k1", thread: "a", shown: ["a-1"] } })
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
  await next.outbox(undefined, { key: "k1" })
  expect(next.composers()).toEqual({})
  expect(open().composers()).toEqual({})

  first.desk.composer("k2", { ...words, key: "k2" })
  first.desk.submit("k2")
  const changed = open()
  changed.desk.composer("k2", { text: "Saturday?", touched: true })
  await changed.outbox(undefined, { key: "k2" })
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

it("takes out one that went long ago, and never sends it again", async () => {
  const press = () => { const page = open(); page.desk.composer("k1", words); page.desk.submit("k1") }
  press()
  const next = open()
  await vi.advanceTimersByTimeAsync(5_000)
  expect(next.of("mail.outbox").at(-1)!.keys).toEqual(["k1"])
  await next.outbox(["k1"])
  expect(next.composers()).toEqual({})
  expect(open().composers()).toEqual({})

  // He presses Send again before the brain has said so, also to a brain that can't say.
  for (const spent of [["k1"], undefined]) {
    press()
    const again = open()
    again.desk.submit("k1")
    await flush()
    await again.say("mail.send", { type: "mail.outbox", items: [], spent })
    expect(again.desk.snapshot().outbox).toEqual([])
    expect(open().composers()).toEqual({})
  }
})

it("keeps the words of one he took back when the window closes before anyone answers", async () => {
  const first = open()
  first.desk.composer("k1", words)
  first.desk.submit("k1")
  await flush()
  await first.say("mail.send", { type: "mail.outbox", items: [{ key: "k1", account: "work", state: "held", to: words.to, subject: "Dinner", at: NOW, compose: { key: "k1", account: "work", to: words.to, subject: "Dinner", text: words.text } }], spent: [] })
  expect(open().composers()).toEqual({})
  void first.desk.takeBack("k1")
  await flush()
  const next = open()
  await next.outbox([])
  expect(next.composers().k1.text).toBe(words.text)
  next.desk.submit("k1")
  await flush()
  await next.say("mail.send", { type: "mail.outbox", items: [], spent: [] })
  // Taking it back used up its key, so it goes as a new one, once.
  const { compose } = next.of("mail.send").at(-1)!
  expect(compose).toMatchObject({ text: words.text, to: words.to })
  expect(compose.key).not.toBe("k1")
  expect(next.of("mail.send")).toHaveLength(2)
  expect(next.desk.snapshot().outbox).toMatchObject([{ key: compose.key, state: "held" }])
  await next.say("mail.send", { type: "mail.outbox", items: [], spent: [] })
  expect(next.of("mail.send")).toHaveLength(2)
  expect(next.desk.snapshot().outbox).toMatchObject([{ key: compose.key, state: "failed" }])
})

it("opens one he took back again when only the brain's answer was lost, now or once it can be asked", async () => {
  const held = { key: "k1", account: "work", state: "held", to: words.to, subject: "Dinner", at: NOW }
  for (const asked of ["at once", "later", "still going"]) {
    localStorage.clear()
    const { desk, say, composers } = open()
    desk.composer("k1", words)
    desk.submit("k1")
    await flush()
    await say("mail.send", { type: "mail.outbox", items: [held], spent: [] })
    void desk.takeBack("k1")
    await vi.advanceTimersByTimeAsync(20_000)
    if (asked === "later") {
      await vi.advanceTimersByTimeAsync(20_000)
      expect(composers()).toEqual({})
      expect(open().composers().k1.text).toBe(words.text)
      void desk.loadOutbox()
    }
    await say("mail.outbox", { type: "mail.outbox", items: asked === "still going" ? [held] : [], spent: [] })
    expect(Object.values(composers()).map(({ key, text }) => [key === "k1", text])).toEqual(asked === "still going" ? [] : [[false, words.text]])
    expect(desk.snapshot().outbox.map(({ key }) => key)).toEqual(asked === "still going" ? ["k1"] : [])
    if (asked === "still going") expect(open().composers()).toEqual({})
    desk.dispose()
  }
})

it("says the first version went when he has changed it since, and keeps what he changed", async () => {
  const first = open()
  first.desk.composer("k1", words)
  first.desk.submit("k1")
  const next = open()
  next.desk.composer("k1", { text: "Saturday?", touched: true })
  vi.mocked(toast).mockClear()
  await next.outbox(["k1"])
  void next.desk.loadOutbox()
  await next.outbox(["k1"])
  expect(vi.mocked(toast).mock.calls.map(([said]) => said)).toEqual(["The first version was sent"])
  expect(next.composers().k1.text).toBe("Saturday?")
})

const saved = { key: "k1", kind: "reply", account: "work", to: ["ana@example.com"], cc: [], bcc: [], subject: "Re: Dinner", text: "Friday", thread: "t1", draft: "d1", saved: "saved", touched: false } as unknown as Composer
const inGmail = (draft?: object) => ({ type: "mail.thread", thread: { id: "t1", account: "work", subject: "Dinner", labels: [], messages: [
  { id: "m1", from: { name: "Ana", email: "ana@example.com" }, to: [], cc: [], at: NOW, labels: [], snippet: "", text: "When?", files: [] },
  ...(draft ? [{ id: "m2", from: { email: "me@example.com" }, to: [{ email: "ana@example.com" }], cc: [], at: NOW, labels: ["DRAFT"], snippet: "", files: [], draft: "d1", ...draft }] : []),
] } })

it("shows a reply Gmail had saved as Gmail has it now", async () => {
  open().desk.composer("k1", saved)
  const next = open()
  expect(next.composers()).toEqual({})
  await vi.advanceTimersByTimeAsync(5_000)
  await next.say("mail.thread", inGmail({ text: "Saturday, from my phone" }))
  expect(next.composers().k1).toMatchObject({ text: "Saturday, from my phone", draft: "d1", saved: "saved" })
  expect(next.of("mail.draft.save")).toEqual([])
})

it("drops a reply whose draft he sent from his phone", async () => {
  open().desk.composer("k1", saved)
  const next = open()
  await vi.advanceTimersByTimeAsync(5_000)
  await next.say("mail.thread", inGmail())
  expect(open().composers()).toEqual({})
  await vi.advanceTimersByTimeAsync(5_000)
  await next.say("mail.thread", inGmail())
  expect(next.composers()).toEqual({})
  expect(localStorage.getItem("remy.words")).toBeNull()
})

it("keeps a saved reply for next time when Gmail can't be read, and never hides words Gmail doesn't have", async () => {
  open().desk.composer("k1", saved)
  const next = open()
  await vi.advanceTimersByTimeAsync(5_000)
  await next.say("mail.thread", { type: "error", error: "Gmail didn't answer" })
  const later = open()
  await vi.advanceTimersByTimeAsync(5_000)
  await later.say("mail.thread", inGmail({ text: "Friday" }))
  expect(later.composers().k1.text).toBe("Friday")
  later.desk.composer("k1", { text: "Friday at seven", touched: true })
  expect(open().composers().k1.text).toBe("Friday at seven")
})

it.each(["missing", "other", "error", "empty"])("only clears a saved new message after matching Drafts pages: %s", async (kind) => {
  const draft = { ...words, draft: "d1", saved: "saved", touched: false }
  new Words("home-a").set("mail:k1", draft)
  const next = open()
  await vi.advanceTimersByTimeAsync(500)
  const page = kind === "missing" ? undefined : { account: kind === "other" ? "home" : "work", rows: [], ...(kind === "error" && { error: "Busy" }) }
  for (let i = 0; i < 2; i++) {
    const request = next.of("mail.list").filter((message) => message.view.label === "DRAFT")[i]
    if (!request) break
    next.desk.receive({ type: "mail.page", id: request.id, left: 0, page } as Inbound)
    await flush()
    await vi.advanceTimersByTimeAsync(3_100)
  }
  expect(next.of("mail.list").filter((message) => message.view.label === "DRAFT")).toHaveLength(kind === "empty" ? 2 : 1)
  expect(new Words("home-a").get("mail:k1")).toEqual(kind === "empty" ? undefined : draft)
  expect(next.of("mail.draft.discard")).toEqual([])
})

it("finds a new message Gmail had saved among the drafts", async () => {
  const page = { type: "mail.page", left: 0, page: { account: "work", rows: [{ id: "t1", account: "work", subject: "Dinner", people: [], snippet: "", at: NOW, unread: false, starred: false, labels: ["DRAFT"], messages: ["m2"], draft: true }] } }
  open().desk.composer("k1", { ...saved, kind: "new", thread: undefined, subject: "Dinner" })
  const next = open()
  await vi.advanceTimersByTimeAsync(5_000)
  const asked = next.of("mail.list").find((message) => message.view.label === "DRAFT")!
  next.desk.receive({ id: asked.id, ...page } as unknown as Inbound)
  await flush()
  await next.say("mail.thread", inGmail({ text: "Saturday" }))
  expect(next.composers().k1).toMatchObject({ text: "Saturday", subject: "Dinner" })
})

it("puts a saved message behind the one he has started since", async () => {
  open().desk.composer("k1", saved)
  const next = open()
  next.desk.composer("k2", { ...words, key: "k2" })
  await vi.advanceTimersByTimeAsync(5_000)
  await next.say("mail.thread", inGmail({ text: "Friday" }))
  expect(Object.keys(next.composers())).toEqual(["k1", "k2"])
})

it("says when the draft he wrote more of has gone from Gmail, and keeps his words", async () => {
  open().desk.composer("k1", { ...saved, touched: true, text: "Friday at seven" })
  const next = open()
  expect(next.composers().k1.text).toBe("Friday at seven")
  vi.mocked(toast).mockClear()
  await vi.advanceTimersByTimeAsync(5_000)
  await next.say("mail.thread", inGmail())
  await vi.advanceTimersByTimeAsync(5_000)
  await next.say("mail.thread", inGmail())
  expect(vi.mocked(toast).mock.calls.map(([said]) => said)).toEqual(["Gmail no longer has this draft"])
  expect(next.composers().k1).toMatchObject({ text: "Friday at seven", draft: undefined })
})

it("keeps his last words when the window closes with a second save still waiting", async () => {
  const first = open()
  const compose = { key: "k1", account: "work", to: saved.to, subject: saved.subject, thread: "t1", draft: "d1" }
  first.desk.composer("k1", { ...saved, text: "Fri", saved: undefined })
  void first.desk.saveDraft({ ...compose, text: "Fri" })
  first.desk.composer("k1", { text: "Friday at seven" })
  void first.desk.saveDraft({ ...compose, text: "Friday at seven" })
  await flush()
  await first.say("mail.draft.save", { type: "mail.draft", draft: "d1" })
  expect(open().composers().k1?.text).toBe("Friday at seven")
})
