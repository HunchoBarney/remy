// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { toast } from "sonner"
import { DRAFT_INCOMING, type MailAnswer, type MailOut, type MailRequest } from "@/lib/mail"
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
    desk.receive({ type: "mail.review", id, review: { ticket: crypto.randomUUID(), from: "me@example.com", to: compose.to, ...(compose.draft_files && { subject: compose.subject, files: desk.snapshot().composers[key].kept }), messages: [{ id: "a-1", from: "ana@example.com", text: "Dinner?", at: NOW, sent: false }] } })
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

it.each([false, true])("only renews unsent words for edits after matching reads (edit: %s)", async (edit) => {
  const first = open()
  first.desk.composer("k1", { ...saved, shown: ["m1"], opened: "m2" })
  first.desk.composer("k1", { text: "", touched: true })
  first.desk.composer("k1", { typing: { bcc: "b" } })
  first.desk.dispose()
  const stamp = () => JSON.parse(localStorage.getItem("remy.words")!).places["mail:k1"].at
  expect(stamp()).toBe(NOW)
  for (const day of [30, 89]) {
    vi.setSystemTime(NOW + day * 86_400_000)
    const next = open()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(next.composers().k1.sourceRecipients).toBeUndefined()
    await next.say("mail.thread", inGmail({ text: "Friday" }))
    expect(next.composers().k1).toMatchObject({ text: "", typing: { bcc: "b" }, sourceRecipients: { id: "m2" } })
    expect(stamp()).toBe(NOW)
    if (edit && day === 89) {
      next.desk.composer("k1", { typing: { bcc: "bo" } })
      expect(stamp()).toBe(Date.now())
    }
    await vi.advanceTimersByTimeAsync(2_000)
    expect([...next.of("mail.draft.save"), ...next.of("mail.send"), ...next.of("mail.draft.discard")]).toEqual([])
    next.desk.dispose()
  }
  vi.setSystemTime(NOW + 91 * 86_400_000)
  const kept = new Words("home-a").get("mail:k1")
  if (edit) expect(kept).toMatchObject({ text: "", typing: { bcc: "bo" } })
  else expect(kept).toBeUndefined()
})

for (const pause of [false, true]) for (const primary of [false, true]) it(`restores the original recipients before applying unsaved edits (primary: ${primary}, pause: ${pause})`, async () => {
  const before = open()
  const source = { id: "m2", reviewed: true, cc: ["old@example.com"], people: { to: saved.to, bcc: [] } }
  const proposed = { to: ["sam@example.com"], cc: ["copy@example.com"], bcc: ["pat@example.com"] }
  before.desk.composer("k1", { ...saved, shown: ["m1"], opened: "m2", discardRevision: "discard-only", sourceRecipients: source, ...proposed, touched: true, ...(primary && { base: 3 }) })
  const stored = new Words("home-a").get("mail:k1")
  expect(JSON.stringify(stored)).not.toContain("old@example.com")
  expect(stored).not.toHaveProperty("sourceRecipients")
  const next = open()
  await vi.advanceTimersByTimeAsync(5_000)
  await next.submit("k1")
  expect(next.of("mail.submit")).toEqual([])
  next.desk.composer("k1", { text: "Still editing", touched: true })
  const read = inGmail({ text: "Friday", cc: [{ email: "old@example.com" }] })
  await next.say("mail.thread", { ...read, thread: { ...read.thread, ...(primary && { saved: 3 }) } })
  expect(next.composers().k1).toMatchObject({ ...proposed, text: "Still editing", discardRevision: "discard-only", sourceRecipients: source })
  if (pause) await vi.advanceTimersByTimeAsync(1_500)
  else await next.submit("k1")
  expect(next.of(pause ? "mail.draft.save" : "mail.submit")).toMatchObject([{ compose: { ...proposed, text: "Still editing", shown: ["m1"], opened: "m2", opened_people: source.people, opened_cc: source.cc } }])
})

it.each(["changed", "version", "hidden", "clipped", "html", "empty", "unread"])("keeps the unsaved Bcc for review without adopting a different source: %s", async (mode) => {
  open().desk.composer("k1", { ...saved, shown: ["m1"], opened: "m2", discardRevision: "m3", bcc: ["pat@example.com"], touched: true, base: 3 })
  const next = open()
  await vi.advanceTimersByTimeAsync(5_000)
  const read = inGmail({ id: mode === "changed" ? "m3" : "m2", text: mode === "empty" ? undefined : "Friday", hidden: mode === "hidden" ? 1 : 0, clipped: mode === "clipped", ...(mode === "html" && { html: "<b>Friday</b>" }) })
  await next.say("mail.thread", mode === "unread" ? { type: "error", error: "Busy" } : { ...read, thread: { ...read.thread, saved: mode === "version" ? 4 : 3 } })
  await next.submit("k1")
  await vi.advanceTimersByTimeAsync(2_000)
  expect(next.of("mail.submit")).toEqual([])
  expect(next.of("mail.draft.save")).toEqual([])
  expect(next.composers().k1).toMatchObject({ other: { version: 0 }, opened: "m2", base: 3, bcc: ["pat@example.com"] })
  expect(next.composers().k1.sourceRecipients).toBeUndefined()
})

const phoneFile = { id: "f2", name: "phone.pdf", mime: "application/pdf", size: 5 }

it.each(["add", "swap", "remove", "later", "spent", "unnamed", "close early"])("keeps the original upload receipt through Close and restart: %s", async (mode) => {
  const a = { key: "a", name: "A.pdf", mime: "application/pdf", size: 5 }
  const b = { ...a, key: "b", name: "B.pdf" }
  const start = () => {
    const page = open()
    page.desk.sync({ connection: "online", features: ["mail.v1", "mail.one_draft"], apps: [gmail("work", "home")], loaded: { apps: true } as never, settings: null as never })
    return page
  }
  const first = start()
  first.desk.composer("k1", { ...saved, draft: undefined, saved: undefined, base: 0, touched: true, shown: ["m1"], files: [{ ...a, id: "a" }] })
  if (mode === "close early") first.desk.close("k1")
  else await vi.advanceTimersByTimeAsync(1_500)
  await first.say("mail.draft.save", { type: "mail.draft", draft: "d1", version: 1, opened: "m2" })
  if (mode !== "close early") first.desk.close("k1")
  expect(first.composers()).toEqual({})
  if (mode === "spent") await first.outbox(["k1"])
  const read = inGmail({ text: "Friday", files: [phoneFile] })
  const thread = { ...read.thread, seen: ["m1"], saved: mode === "later" ? 2 : 1, saved_draft: mode === "unnamed" ? undefined : "d1" }
  first.desk.resume(thread as never, thread.messages[1] as never)
  const [back] = Object.values(first.composers())
  if (["later", "spent", "unnamed"].includes(mode)) return void expect(back.key).not.toBe("k1")
  expect(back).toMatchObject({ key: "k1", base: 1, opened: "m2", files: [a] })
  await vi.advanceTimersByTimeAsync(2_000)
  expect(first.of("mail.draft.save")).toHaveLength(1)
  const files = mode === "remove" ? [] : mode === "add" ? [a, b] : [b]
  first.desk.composer(back.key, { files: files.map((file) => ({ ...file, id: file.key })), touched: true })
  first.desk.dispose()
  const next = start()
  await vi.advanceTimersByTimeAsync(5_000)
  expect(next.of("mail.thread").at(-1)!.resume).toEqual({ key: "k1", draft: "d1", opened: "m2", base: 1 })
  const original = "a".repeat(64)
  await next.say("mail.thread", { ...read, thread: { ...thread, seen: ["m1", "m3"] }, uploads: { id: "m2", count: 1, original } })
  for (const wait of [1_500, 5_000, 30_000]) {
    await vi.advanceTimersByTimeAsync(wait)
    expect(next.of("mail.draft.save").at(-1)!.compose).toMatchObject({ key: "k1", draft: "d1", opened: "m2", opened_files: 1, opened_uploads: original, shown: ["m1"], files })
    await next.say("mail.draft.save", { type: "error", error: DRAFT_INCOMING })
  }
  expect(next.of("mail.draft.save")[2].base).toBe(1)
  expect(next.composers().k1.other).toBeUndefined()
  next.desk.writing.review("k1", { ...thread, seen: ["m1", "m3"] } as never)
  await vi.advanceTimersByTimeAsync(1_500)
  expect(next.of("mail.draft.save")[3].compose).toMatchObject({ key: "k1", draft: "d1", opened_uploads: original, shown: ["m1", "m3"], files })
  await next.say("mail.draft.save", { type: "mail.draft", draft: files.length ? "d1" : "d2", version: 2, opened: "m4" })
  expect(next.composers().k1).toMatchObject({ base: 2, saved: "saved", files })
  expect(next.of("mail.send").length + next.of("mail.draft.discard").length).toBe(0)
})

for (const primary of [false, true]) it.each(["add", "swap", "remove", "missing", "version", "revision", "count", "malformed", "lost"])("rejoins a dirty upload: %s (primary: " + primary + ")", async (mode) => {
  const a = { key: "up-a", name: "A.pdf", mime: "application/pdf", size: 5 }
  const b = { ...a, name: "B.pdf", key: "up-b" }
  const files = mode === "remove" ? [] : mode === "add" ? [a, b] : [b]
  const proposed = files.map((one) => ({ ...one, id: one.key }))
  const base = primary ? 3 : undefined
  open().desk.composer("k1", { ...saved, touched: true, base, files: proposed, discardRevision: "discard-only",
    sourceFiles: { id: "m2", count: 1, original: [a] }, sourceRecipients: { id: "m2", cc: [], people: { to: saved.to, bcc: [] } } })
  const stored = () => new Words("home-a").get("mail:k1")
  expect(stored()).not.toHaveProperty("sourceFiles")
  if (mode !== "add") expect(JSON.stringify(stored())).not.toContain(a.key)
  const next = open()
  await vi.advanceTimersByTimeAsync(5_000)
  const resume = next.of("mail.thread").at(-1)!.resume
  expect(resume).toEqual({ key: "k1", draft: "d1", opened: "m2", base })
  const read = inGmail({ id: mode === "revision" ? "m3" : "m2", text: "Friday", files: [phoneFile] })
  const original = "a".repeat(64)
  const uploads = mode === "missing" ? undefined : { id: "m2", count: mode === "count" ? 2 : 1, original: mode === "malformed" ? "bad" : original }
  await next.say("mail.thread", { ...read, thread: { ...read.thread, saved: mode === "version" ? 4 : base }, uploads })
  await vi.advanceTimersByTimeAsync(2_000)
  expect(next.of("mail.draft.save")).toEqual([])
  expect(next.composers().k1.files).toEqual(proposed)
  expect(JSON.stringify(stored())).not.toContain(original)
  if (["add", "swap", "remove", "lost"].includes(mode)) {
    next.desk.writing.review("k1", { ...read.thread, seen: ["m1"] } as never)
    await vi.advanceTimersByTimeAsync(1_500)
    expect(next.of("mail.draft.save")[0].compose).toMatchObject({ draft: "d1", opened: "m2", shown: ["m1"], opened_files: 1, opened_uploads: original, files })
    if (mode !== "lost") {
      const draft = files.length ? "d1" : "d2"
      await next.say("mail.draft.save", { type: "mail.draft", draft, opened: "m3", ...(primary && { version: 4 }) })
      next.desk.composer("k1", { touched: true, text: "Later" })
      await vi.advanceTimersByTimeAsync(1_500)
      const later = next.of("mail.draft.save")[1].compose
      expect(later).toMatchObject({ draft, text: "Later", shown: ["m1"] })
      expect(later.opened_uploads ?? later.opened_files).toBeUndefined()
      return
    }
    for (const delay of [5_000, 30_000, 1_500]) {
      await next.say("mail.draft.save", { type: "error", error: "Check your draft" })
      await vi.advanceTimersByTimeAsync(delay)
    }
  }
  expect(next.composers().k1).toMatchObject({ draft: "d1", opened: "m2", files: proposed, other: { version: 0 } })
  next.desk.submit("k1")
  next.desk.writing.separate("k1")
  const [local] = Object.values(next.composers())
  expect(local.key).not.toBe("k1")
  expect(local.files).toEqual(proposed)
  expect([local.draft, local.opened, local.base, local.sourceFiles]).toEqual(Array(4).fill(undefined))
  expect(next.of("mail.send").length + next.of("mail.draft.discard").length).toBe(0)
})

it.each(["plain", "file", "clipped"])("checks the restored phone reply before Send: %s", async (kind) => {
  open().desk.composer("k1", { ...saved, opened: "m1", discardRevision: "m1", base: 1 })
  let next = open()
  await vi.advanceTimersByTimeAsync(5_000)
  const files = kind === "file" ? [phoneFile] : []
  const read = inGmail({ text: "Saturday", files, clipped: kind === "clipped" })
  await next.say("mail.thread", { ...read, thread: { ...read.thread, saved: 2 } })
  if (kind === "clipped") {
    expect(next.composers().k1).toBeUndefined()
    expect([...next.of("mail.submit"), ...next.of("mail.draft.save"), ...next.of("mail.draft.discard")]).toEqual([])
    next.desk.dispose()
    next = open()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(next.of("mail.thread")).toHaveLength(1)
    const complete = inGmail({ text: "Saturday" })
    await next.say("mail.thread", { ...complete, thread: { ...complete.thread, saved: 2 } })
  }
  expect(next.composers().k1).toMatchObject({ draft: "d1", text: "Saturday", base: 2, ...(files.length && { kept: files }) })
  next.desk.composer("k1", { discardRevision: "discard-only" })
  await next.submit("k1")
  await vi.advanceTimersByTimeAsync(2_000)
  expect(next.of("mail.draft.save")).toEqual([])
  expect(next.of("mail.submit")).toHaveLength(1)
  const { compose } = next.of("mail.submit")[0]
  expect(compose).toMatchObject({ draft: "d1", opened: "m2", base: 2, text: "Saturday" })
  expect(Boolean(compose.draft_files)).toBe(Boolean(files.length))
})

it("waits for an explicit separate reply after a dirty secondary with a file disappears", async () => {
  open().desk.composer("k1", { ...saved, touched: true, text: "Friday at seven", opened: "m1", discardRevision: "m1", kept: [phoneFile] })
  const next = open()
  const primary = inGmail({ draft: "primary", text: "Other reply" })
  for (let i = 0; i < 2; i++) {
    await vi.advanceTimersByTimeAsync(5_000)
    await next.say("mail.thread", primary)
  }
  const local = next.composers().k1
  expect(local).toMatchObject({ text: "Friday at seven", other: { version: 0 }, files: [{ name: phoneFile.name, error: expect.any(String) }] })
  expect([local.draft, local.kept, local.opened, local.discardRevision, local.base]).toEqual(Array(5).fill(undefined))
  await next.submit("k1")
  await vi.advanceTimersByTimeAsync(3_000)
  expect(next.of("mail.draft.save")).toEqual([])
  next.desk.writing.settle("k1", true)
  const [key] = Object.keys(next.composers())
  expect(key).not.toBe("k1")
  await next.submit(key)
  await vi.advanceTimersByTimeAsync(3_000)
  expect(next.of("mail.submit")).toEqual([])
  expect(next.of("mail.draft.save")).toEqual([])
  next.desk.unattach(key, next.composers()[key].files![0].id)
  next.desk.composer(key, { files: [{ ...phoneFile, key: "attached" }], touched: true })
  await vi.advanceTimersByTimeAsync(2_000)
  const { compose, base } = next.of("mail.draft.save")[0]
  expect(compose).toMatchObject({ key, text: "Friday at seven", files: [{ key: "attached" }] })
  expect([base, compose.draft, compose.opened, compose.draft_files]).toEqual(Array(4).fill(undefined))
  await next.say("mail.draft.save", { type: "mail.draft", draft: "new", version: 2, opened: "m2" })
  next.desk.composer(key, { text: "Friday at eight", touched: true })
  await vi.advanceTimersByTimeAsync(2_000)
  expect(next.of("mail.draft.save")[1].compose).toMatchObject({ draft: "new", text: "Friday at eight", files: [{ key: "attached" }] })
  await next.say("mail.draft.save", { type: "mail.draft", draft: "new", version: 3, opened: "m3" })
  await next.submit(key)
  expect(next.of("mail.submit")[0].compose).toMatchObject({ draft: "new", base: 3, text: "Friday at eight", files: [{ key: "attached" }] })
  expect(next.of("mail.draft.discard")).toEqual([])
})

it("shows a reply Gmail had saved as Gmail has it now", async () => {
  open().desk.composer("k1", saved)
  const next = open()
  expect(next.composers()).toEqual({})
  await vi.advanceTimersByTimeAsync(5_000)
  await next.say("mail.thread", inGmail({ text: "Saturday, from my phone" }))
  expect(next.composers().k1).toMatchObject({ text: "Saturday, from my phone", draft: "d1", saved: "saved" })
  expect(next.of("mail.draft.save")).toEqual([])
})

for (const result of ["ok", "error", "timeout", "clipped"]) it(`discards only the Gmail revision shown after reopening a saved reply (${result})`, async () => {
  const first = open()
  first.desk.composer("k1", { ...saved, draft: undefined, saved: undefined, text: "Friday", touched: true })
  await vi.advanceTimersByTimeAsync(1_500)
  await first.say("mail.draft.save", { type: "mail.draft", draft: "d1", version: 1, opened: "m1-draft" })
  expect(first.composers().k1.discardRevision).toBe("m1-draft")
  first.desk.dispose()
  const next = open()
  await vi.advanceTimersByTimeAsync(5_000)
  const read = inGmail({ text: "Saturday, from my phone", clipped: result === "clipped" })
  await next.say("mail.thread", { ...read, thread: { ...read.thread, saved: 2 } })
  if (result === "clipped") {
    expect(next.composers().k1).toBeUndefined()
    expect([...next.of("mail.submit"), ...next.of("mail.draft.save"), ...next.of("mail.draft.discard")]).toEqual([])
    return
  }
  const restored = next.composers().k1
  expect(restored).toMatchObject({ text: "Saturday, from my phone", draft: "d1", base: 2 })
  expect(restored.opened).toBeUndefined()
  vi.mocked(toast).mockClear()
  vi.mocked(toast.error).mockClear()
  const reads = next.of("mail.thread").length
  void next.desk.discard("k1")
  const success = () => vi.mocked(toast).mock.calls.filter(([text]) => text === "Draft discarded")
  expect(success()).toHaveLength(0)
  expect(next.of("mail.draft.discard")).toMatchObject([{ draft: "d1", opened: "m2" }])
  if (result === "timeout") await vi.advanceTimersByTimeAsync(30_000)
  else await next.say("mail.draft.discard", result === "ok" ? { type: "ok" } : { type: "error", error: "Review it again" })
  await flush()
  expect(success()).toHaveLength(result === "ok" ? 1 : 0)
  if (result !== "ok") {
    expect(toast.error).toHaveBeenCalledWith("Couldn’t confirm discard", expect.objectContaining({ description: expect.stringContaining("Open the conversation") }))
    expect(next.of("mail.thread")).toHaveLength(reads + 1)
    expect(next.desk.threadOf({ account: "work", id: "t1" }).thread?.messages.at(-1)?.draft).toBe("d1")
  }
  expect(next.of("mail.draft.save")).toEqual([])
  expect(next.of("mail.send")).toEqual([])
})

it("does not take a message without draft evidence for an empty saved reply", async () => {
  open().desk.composer("k1", saved)
  const next = open()
  await vi.advanceTimersByTimeAsync(5_000)
  await next.say("mail.thread", inGmail({ more: true }))
  expect(next.of("mail.body")).toMatchObject([{ message: "m2" }])
  await next.say("mail.body", { type: "mail.body", message: { ...inGmail().thread.messages[0], id: "m2", text: "" } })
  expect(next.composers()).toEqual({})
  expect(next.of("mail.draft.discard")).toEqual([])
  expect(next.of("mail.draft.save")).toEqual([])
})

it("keeps an unread Gmail edit parked when a preview is all the thread has", async () => {
  open().desk.composer("k1", saved)
  const next = open()
  await vi.advanceTimersByTimeAsync(5_000)
  await next.say("mail.thread", inGmail({ snippet: "Please hold", more: true }))
  expect(next.of("mail.body")).toMatchObject([{ message: "m2" }])
  await next.say("mail.body", { type: "error", error: "Not available" })
  expect(next.composers()).toEqual({})
  next.desk.close("k1")
  expect(next.of("mail.draft.discard")).toEqual([])
  expect(next.of("mail.draft.save")).toEqual([])
})

for (const field of ["cc", "bcc"]) for (const how of ["close", "address", "discard", "clear"]) it(`keeps a restored ${field}-only reply unless he discards or clears it (${how})`, async () => {
  open().desk.composer("k1", { ...saved, discardRevision: "m1-draft" })
  const next = open()
  await vi.advanceTimersByTimeAsync(5_000)
  const copy = "alex@example.com"
  await next.say("mail.thread", inGmail({ text: "", [field]: [{ email: copy }] }))
  expect(next.composers().k1).toMatchObject({ draft: "d1", discardRevision: "m2", text: "", [field]: [copy] })
  if (how === "address") next.desk.composer("k1", { cc: ["sam@example.com"], touched: true })
  if (how === "clear") {
    next.desk.composer("k1", { text: "Type", touched: true })
    next.desk.composer("k1", { text: "", touched: true })
  }
  if (how === "discard") next.desk.discard("k1")
  else next.desk.close("k1")
  expect(next.composers()).toEqual({})
  if (how === "clear" || how === "discard") {
    expect(next.of("mail.draft.discard")).toMatchObject([{ draft: "d1", opened: "m2" }])
    await next.say("mail.draft.discard", { type: "ok" })
  } else expect(next.of("mail.draft.discard")).toEqual([])
  expect(next.of("mail.draft.save")).toEqual([])
  expect(next.of("mail.send")).toEqual([])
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
