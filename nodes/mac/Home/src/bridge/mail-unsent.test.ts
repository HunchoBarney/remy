// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { toast } from "sonner"
import { reviewed } from "./reply-bridge.fixture"
import { CHECK_REPLY, ONE_DRAFT, type MailAnswer, type MailOut, type MailRequest, type MailThread } from "@/lib/mail"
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
function open(key = "home-a", mailboxes = ["work", "home"], stale = false, one = false, auto = true) {
  const sent: Sent[] = []
  let kept = new Words(key)
  const accept = reviewed((frame) => desk.receive(frame))
  const desk: MailDesk = new MailDesk((message) => { sent.push(message as Sent); if (auto) accept(message) }, () => kept)
  const sync = (keys: string[], cached = false) => desk.sync({ ...(cached && { stale: { apps: NOW - 60_000 } }), connection: "online", features: ["gmail.reply.once", "mail.v1", ...(one ? [ONE_DRAFT] : [])], apps: [gmail(...keys)], loaded: { apps: true } as never, settings: null as never, mail: null, reading: [] })
  sync(mailboxes, stale)
  return {
    desk, sent, sync, composers: () => desk.snapshot().composers,
    outbox: async (spent: string[] | undefined, ...items: Partial<MailOut>[]) => { await vi.advanceTimersByTimeAsync(5_000); desk.receive({ type: "mail.outbox", id: sent.filter((message) => message.type === "mail.outbox").at(-1)!.id, items: items.map((item) => ({ account: "work", state: "sent", at: NOW, ...item })), spent } as MailAnswer as Inbound); await flush() },
    say: async (type: string, answer: object) => { desk.receive({ id: sent.filter((message) => message.type === type || (type === "mail.send" && message.type === "mail.commit")).at(-1)!.id, ...answer } as Inbound); await flush() },
    signOut: () => { kept = forgetWords(kept); desk.clear() },
    of: (type: string) => sent.filter((message) => message.type === type || (type === "mail.send" && message.type === "mail.commit")),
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

it("brings a reply held for a newer message back held, whether the window closed before or after he was told, and never sends it by itself", async () => {
  const reply: Composer = { ...words, kind: "reply", thread: "a", shown: ["a-1"] }
  const compose = { key: "k1", account: "work", to: words.to, subject: words.subject, text: words.text, thread: "a", shown: ["a-1"] }
  const held = { key: "k1", state: "failed" as const, thread: "a", error: "Priya wrote after you opened this", compose }
  const first = open()
  first.desk.composer("k1", reply)
  first.desk.submit("k1")
  for (const _ of ["before he was told", "after"]) {
    const next = open()
    await next.outbox([], held)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(next.composers()).toEqual({})
    expect(next.desk.snapshot().outbox).toMatchObject([{ key: "k1", state: "failed", error: "Priya wrote after you opened this" }])
    next.desk.sendAgain("k1")
    const message = { id: "a-1", labels: ["INBOX"], from: { name: "Priya", email: "priya@example.com" }, to: [], cc: [], at: NOW, snippet: "", files: [] }
    await next.say("mail.thread", { type: "mail.thread", thread: { account: "work", id: "a", subject: words.subject, labels: ["INBOX"], messages: [message, { ...message, id: "a-2" }], seen: ["a-1", "a-2"] } })
    expect(next.of("mail.send")).toEqual([])
    next.desk.go({ account: "work", id: "a" })
    next.desk.sendAgain("k1")
    await flush()
    expect(next.of("mail.send")).toMatchObject([{ compose: { key: "k1", text: words.text, shown: ["a-1", "a-2"] } }])
  }
})

it("says what was on screen when he began a reply that comes back in its box", async () => {
  const first = open()
  first.desk.composer("k1", { ...words, kind: "reply", thread: "a", shown: ["a-1"] })
  first.desk.submit("k1")
  const next = open()
  expect(next.of("mail.send")).toEqual([])
  next.desk.submit("k1")
  await flush()
  expect(next.of("mail.send").at(-1)).toMatchObject({ compose: { key: "k1", thread: "a", shown: ["a-1"] } })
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

for (const field of ["to", "cc", "bcc"] as const) for (const source of ["kept", "upload", "removed"]) it(`relaunch before saving an edited ${field} with a ${source} file`, async () => {
  const start = () => open("home-a", ["work"], false, true)
  const first = start()
  const pdf = { id: "pdf", name: "terms.pdf", mime: "application/pdf", size: 10 }
  const files = source === "kept" ? { kept: [pdf] } : { files: source === "removed" ? [] : [{ ...pdf, key: "A" }] }
  first.desk.composer("k1", { ...saved, opened: "m2", shown: ["m1"], ...files })
  first.desk.composer("k1", { [field]: ["lee@example.com"], touched: true })
  first.desk.dispose()
  expect(first.of("mail.draft.save")).toEqual([])
  const next = start()
  expect(next.composers().k1).toMatchObject({ [field]: ["lee@example.com"], ...files, other: { review: null } })
  await vi.advanceTimersByTimeAsync(5_000)
  await next.say("mail.thread", inGmail({ text: "Friday", files: source === "removed" ? [] : [pdf] }))
  const local = next.composers().k1
  expect(local).toMatchObject({ [field]: ["lee@example.com"], ...files, other: { review: { opened: "m2", to: saved.to, cc: [], bcc: [] } } })
  expect(next.desk.writing.canKeep(local)).toBe(false)
  next.desk.submit("k1")
  await vi.advanceTimersByTimeAsync(3_000)
  for (const type of ["mail.send", "mail.draft.save", "mail.draft.discard"]) expect(next.of(type)).toEqual([])
  next.desk.dispose()
  const reopened = start().composers().k1
  expect(reopened).toMatchObject({ [field]: ["lee@example.com"], ...files, other: { review: null } })
  expect(reopened.opened).toBeUndefined()
})

for (const field of ["to", "cc", "bcc"] as const) it(`pins review to the edit of ${field}, not a later refresh`, async () => {
  const { desk, of, say, composers } = open("home-a", ["work"], false, true)
  const pdf = { id: "pdf", name: "A.pdf", mime: "application/pdf", size: 10, key: "A" }
  desk.composer("k1", { ...saved, opened: "m2", base: 1, files: [pdf] })
  const edit = (email = "lee@example.com") => desk.composer("k1", { [field]: [email], touched: true })
  const read = async (seen: string[]) => {
    const { thread } = inGmail({ text: "Friday", files: [pdf] })
    await say("mail.thread", { type: "mail.thread", thread: { ...thread, seen } })
  }
  const place = { id: "t1", account: "work" }
  desk.go(place, undefined, true)
  await read(["m1"])
  edit("first@example.com")
  await vi.advanceTimersByTimeAsync(1_500)
  expect(of("mail.draft.save")[0].compose.shown).toEqual([])
  await say("mail.draft.save", { type: "error", error: CHECK_REPLY })
  await read(["m1"])
  desk.touch()
  edit()
  void desk.thread("work", "t1", true)
  await read(["m1", "m3"])
  await vi.advanceTimersByTimeAsync(1_500)
  expect(of("mail.draft.save")[1].compose.shown).toEqual(["m1"])
  await say("mail.draft.save", { type: "error", error: CHECK_REPLY })
  await read(["m1", "m3"])
  await vi.advanceTimersByTimeAsync(10_000)
  expect(of("mail.draft.save")).toHaveLength(2)
  expect(composers().k1).toMatchObject({ trouble: CHECK_REPLY, [field]: ["lee@example.com"] })
  edit()
  desk.composer("k1", { text: "Friday", touched: true })
  await vi.advanceTimersByTimeAsync(2_000)
  expect(of("mail.draft.save")).toHaveLength(2)
  expect(composers().k1.trouble).toBe(CHECK_REPLY)
  edit("third@example.com")
  await vi.advanceTimersByTimeAsync(1_500)
  expect(of("mail.draft.save")[2].compose).toMatchObject({ shown: ["m1", "m3"], opened: "m2", draft: "d1", files: [{ key: "A" }] })
  await say("mail.draft.save", { type: "mail.draft", draft: "d1", revision: "m4", version: 2 })
  expect(composers().k1).toMatchObject({ saved: "saved", opened: "m4" })
  expect(composers().k1.trouble).toBeUndefined()
  expect(of("mail.send")).toEqual([])
})

for (const action of ["remove", "replace"]) it(`keeps the proposal when another draft is all that remains: ${action}`, async () => {
  const start = () => open("home-a", ["work"], false, true)
  const first = start()
  const b = { id: "added", key: "B", name: "B.pdf", mime: "application/pdf", size: 10 }
  const files = action === "remove" ? [] : [b]
  first.desk.composer("k1", { ...saved, opened: "m2", base: 1, files, touched: true })
  first.desk.dispose()
  const next = start()
  const other = inGmail({ text: "Other draft", id: "m3", draft: "d2" })
  await vi.advanceTimersByTimeAsync(5_000)
  await next.say("mail.thread", other)
  await vi.advanceTimersByTimeAsync(3_000)
  await next.say("mail.thread", other)
  await vi.advanceTimersByTimeAsync(5_000)
  expect(next.composers().k1).toMatchObject({ draft: "d1", text: "Friday", files, other: { missing: true } })
  for (const type of ["mail.send", "mail.draft.save", "mail.draft.discard"]) expect(next.of(type)).toEqual([])
})

for (const mode of ["To to Cc", "To to Bcc", "Cc to Bcc", "typed", "remove", "prefix"]) it(`keeps the refusal for ineffective recipients: ${mode}`, async () => {
  const { desk, say, of, composers } = open("home-a", ["work"], false, true)
  const file = { id: "a", key: "A", name: "A.pdf", mime: "application/pdf", size: 5 }
  const read = (seen: string[]) => {
    const { thread } = inGmail({ text: "Friday", files: [file] })
    return say("mail.thread", { type: "mail.thread", thread: { ...thread, seen, saved: 1, saved_draft: "d1" } })
  }
  const cc = ["group@example.com"], bcc = ["first@example.com"]
  desk.composer("k1", { ...saved, cc, opened: "m2", base: 1, files: [file] })
  desk.go({ account: "work", id: "t1" })
  await read(["m1"])
  desk.composer("k1", { bcc: mode === "remove" ? [...bcc, ...cc] : bcc, touched: true })
  await vi.advanceTimersByTimeAsync(1_500)
  await say("mail.draft.save", { type: "error", error: CHECK_REPLY })
  await read(["m1", "m3"])
  if (mode === "typed") desk.composer("k1", { typing: { bcc: cc[0] } })
  if (mode === "To to Cc") desk.composer("k1", { cc: [...cc, ...saved.to], touched: true })
  else {
    const extra = mode === "remove" ? [] : mode === "prefix" ? ["mailto:" + saved.to[0]] : mode === "To to Bcc" ? saved.to : cc
    desk.composer("k1", { bcc: [...bcc, ...extra], touched: true })
    desk.composer("k1", { typing: {} })
  }
  await vi.advanceTimersByTimeAsync(2_000)
  expect(composers().k1.trouble).toBe(CHECK_REPLY)
  expect(of("mail.draft.save")).toHaveLength(1)
  desk.composer("k1", { cc: [...cc, ...bcc], touched: true })
  await vi.advanceTimersByTimeAsync(2_000)
  expect(of("mail.draft.save")[1].compose).toMatchObject({ cc: [...cc, ...bcc], shown: ["m1", "m3"] })
  expect(of("mail.send")).toEqual([])
})

for (const when of ["open", "close", "saving", "saved"]) for (const action of ["add", "cancel", "send"]) it(`reopens the acknowledged standalone draft: ${when}, ${action}`, async () => {
  const start = () => open("home-a", ["work"], false, true)
  const first = start()
  const place = { account: "work", id: "t1" }
  const draft = (id: string, key?: string) => {
    const { thread } = inGmail({ id, text: key ? "Friday" : "Thursday", standalone_key: key })
    return { ...thread, seen: [], messages: thread.messages.slice(1) } as MailThread
  }
  const resume = () => {
    const copy = first.desk.threadOf(place).thread!
    first.desk.resume(copy, copy.messages[0])
    return Object.keys(first.composers())[0]
  }
  first.desk.go(place)
  await first.say("mail.thread", { type: "mail.thread", thread: draft("m0") })
  const key = resume()
  first.desk.composer(key, { text: "Friday", touched: true })
  const close = () => { first.desk.close(key); first.desk.go() }
  if (when !== "close") await vi.advanceTimersByTimeAsync(1_500)
  if (when === "saving") void first.desk.thread(place.account, place.id, true)
  if (when === "close" || when === "saving") close()
  const ack = (revision: string) => first.say("mail.draft.save", { type: "mail.draft", draft: "d1", revision })
  await ack("m2")
  if (when === "saving") await ack("m4")
  if (when === "saved") close()
  const opened = when === "saving" ? "m4" : "m2"
  const thread = draft(opened, key)
  if (when !== "open") {
    expect(first.composers()).toEqual({})
    expect(first.of("mail.thread")).toHaveLength(when === "saving" ? 3 : 2)
    expect(first.desk.threadOf(place).thread).toBeUndefined()
    await first.say("mail.thread", { type: "mail.thread", thread })
    if (when === "saving") {
      first.desk.receive({ type: "mail.thread", id: first.of("mail.thread")[1].id, thread: draft("m0") } as MailAnswer as Inbound)
      await flush()
    }
    first.desk.go(place)
  }
  const writer = when === "open" ? key : resume()
  expect(first.composers()[writer]).toMatchObject({ kind: "new", thread: "t1", draft: "d1", opened, text: "Friday" })
  first.desk.attach(writer, [new File(["first"], "A.pdf", { type: "application/pdf" })])
  await vi.waitFor(() => expect(first.of("mail.attach")).toHaveLength(1))
  await first.say("mail.attach", { type: "mail.attached", key: "A" })
  const cancel = action === "cancel", text = cancel ? "Saturday" : "Friday"
  if (cancel) {
    first.desk.unattach(writer, first.composers()[writer].files![0].id)
    first.desk.composer(writer, { text, touched: true })
  }
  first.desk.dispose()
  expect(first.of("mail.draft.save")).toHaveLength(when === "saving" ? 2 : 1)
  const next = start()
  await vi.advanceTimersByTimeAsync(5_000)
  await next.say("mail.thread", { type: "mail.thread", thread })
  const proposal = next.composers()[writer]
  expect(proposal).toMatchObject({ text, files: cancel ? [] : [{ key: "A" }], other: { review: { opened } } })
  next.desk.submit(writer)
  await vi.advanceTimersByTimeAsync(5_000)
  expect(next.of("mail.send")).toEqual([])
  expect(next.of("mail.draft.save")).toEqual([])
  expect(next.desk.writing.canKeep(proposal)).toBe(true)
  expect(writer).toBe(key)
  next.desk.writing.settle(writer, true)
  const send = action === "send"
  if (send) next.desk.submit(writer)
  await vi.advanceTimersByTimeAsync(2_000)
  expect(next.of("mail.send")).toHaveLength(send ? 1 : 0)
  expect(next.of("mail.draft.save")).toHaveLength(send ? 0 : 1)
  const { compose } = next.of(send ? "mail.send" : "mail.draft.save")[0]
  expect(compose).toMatchObject({ key, draft: "d1", opened, text, subject: "Dinner" })
  expect([compose.files?.[0].key, compose.thread, compose.shown]).toEqual([cancel ? undefined : "A", undefined, undefined])
  if (!send) await next.say("mail.draft.save", { type: "mail.draft", draft: "d1", revision: "m6" })
  expect(next.of("mail.draft.discard")).toEqual([])
})

for (const source of ["spent", "busy", "other key", "reply", "cold", "no cache", "draft", "revision", "account", "inline", "delivered"]) it(`rejects an unrelated standalone resume key: ${source}`, async () => {
  const first = open("home-a", ["work", "home"], false, true)
  const { desk, say, composers } = first
  const draft = (extra: object) => {
    const { thread } = inGmail({ text: "Friday", ...extra })
    return { ...thread, messages: thread.messages.slice(1), seen: [] } as MailThread
  }
  const original = draft({ id: "m0", text: "Thursday" })
  desk.resume(original, original.messages[0])
  const [key] = Object.keys(composers())
  desk.composer(key, { text: "Friday", touched: true })
  desk.close(key)
  await say("mail.draft.save", { type: "mail.draft", draft: "d1", revision: "m2" })
  const thread = draft({
    ...(source === "cold" ? {} : source === "reply" ? { plain_key: key } : { standalone_key: source === "other key" ? "different" : key }),
    ...(source === "revision" && { id: "m3" }),
    ...(source === "draft" && { draft: "d2" }),
    ...(source === "inline" && { inline: true }),
  })
  if (source === "account") thread.account = "home"
  if (source === "delivered") thread.seen = ["m1"]
  await say("mail.thread", { type: "mail.thread", thread })
  if (source === "busy") desk.composer(key, { ...words, key, text: "Separate message" })
  if (source === "spent") {
    desk.resume(thread, thread.messages[0])
    expect(composers()[key]).toBeDefined()
    desk.submit(key)
    await say("mail.send", { type: "mail.outbox", items: [], spent: [key] })
  }
  const view = source === "no cache" ? open() : first
  view.desk.resume(thread, thread.messages[0])
  const writer = Object.values(view.composers()).find((one) => one.draft)!
  expect(writer).toMatchObject({ text: "Friday", kind: "new" })
  expect([key, "different"]).not.toContain(writer.key)
  if (source === "busy") expect(composers()[key].text).toBe("Separate message")
  expect(first.of("mail.draft.discard")).toEqual([])
  expect(first.of("mail.draft.save")).toHaveLength(1)
})

for (const mode of ["first", "cancel", "replace", "remove", "phone", "cold", "other", "reply", "account", "thread", "subject", "to", "cc", "bcc", "missing", "incomplete"]) it(`restarts a file edit from a standalone Drafts item: ${mode}`, async () => {
  const start = () => open("home-a", ["work"], false, true)
  const first = start()
  const draft = (extra: object = {}) => {
    const { thread } = inGmail({ text: "Friday", ...extra })
    return { ...thread, messages: thread.messages.slice(1), seen: [] } as MailThread
  }
  const original = draft({ id: "m0", text: "Thursday" })
  first.desk.resume(original, original.messages[0])
  const [key] = Object.keys(first.composers())
  expect(first.composers()[key]).toMatchObject({ kind: "new", thread: "t1", draft: "d1", opened: "m0" })
  const prior = mode === "replace" || mode === "remove"
  const pdf = { id: "old", name: "old.pdf", size: 5, mime: "application/pdf" }
  const upload = async (name: string, id: string) => {
    const count = first.of("mail.attach").length
    first.desk.attach(key, [new File(["first"], name, { type: pdf.mime })])
    await vi.waitFor(() => expect(first.of("mail.attach")).toHaveLength(count + 1))
    if (mode !== "incomplete") await first.say("mail.attach", { type: "mail.attached", key: id })
  }
  first.desk.composer(key, { text: "Friday", touched: true })
  if (prior) await upload(pdf.name, "old")
  await vi.advanceTimersByTimeAsync(2_000)
  expect(first.of("mail.draft.save")[0].compose).toMatchObject({ draft: "d1", text: "Friday", opened: "m0" })
  await first.say("mail.draft.save", { type: "mail.draft", draft: "d1", revision: "m2" })
  const remove = () => first.desk.unattach(key, first.composers()[key].files![0].id)
  if (prior) remove()
  if (mode !== "remove") await upload("A.pdf", "A")
  if (mode === "cancel") remove()
  const text = mode === "first" ? "Friday" : "Friday at seven"
  if (mode !== "first") first.desk.composer(key, { text, touched: true })
  first.desk.dispose()
  expect(first.of("mail.draft.save")).toHaveLength(1)
  const next = start()
  const thread = draft({
    ...(prior ? { files: [pdf] } : mode === "reply" ? { plain_key: key } : mode === "phone" ? { id: "m3" } :
      mode === "cold" ? {} : { standalone_key: mode === "other" ? "elsewhere" : key }),
    ...(["to", "cc", "bcc"].includes(mode) && { [mode]: [{ email: "lee@example.com" }] }),
  })
  if (mode === "subject") thread.subject = "Lunch"
  if (mode === "missing") thread.messages[0].draft = "d2"
  if (mode === "account") thread.account = "home"
  if (mode === "thread") thread.id = "t2"
  await vi.advanceTimersByTimeAsync(5_000)
  await next.say("mail.thread", { type: "mail.thread", thread })
  next.desk.go({ account: "work", id: "t1" })
  await vi.advanceTimersByTimeAsync(5_000)
  if (mode === "missing") {
    await next.say("mail.thread", { type: "mail.thread", thread })
    expect(next.composers()[key].other?.missing).toBe(true)
  }
  const local = next.composers()[key]
  const files = mode === "remove" || mode === "cancel" ? [] : mode === "incomplete" ? [{ name: "A.pdf" }] : [{ key: "A" }]
  expect(local).toMatchObject({ text, files, draft: "d1" })
  expect(next.of("mail.draft.save")).toEqual([])
  const ok = mode === "first" || mode === "cancel"
  expect(next.desk.writing.canKeep(local)).toBe(ok)
  next.desk.submit(key)
  expect(next.of("mail.send")).toEqual([])
  next.desk.writing.settle(key, true)
  await vi.advanceTimersByTimeAsync(2_000)
  if (ok) {
    expect(next.of("mail.draft.save")).toHaveLength(1)
    const [{ compose }] = next.of("mail.draft.save")
    expect(compose).toMatchObject({ draft: "d1", opened: "m2", subject: "Dinner", text })
    expect([compose.thread, compose.shown, compose.files?.[0].key, first.of("mail.attach")[0].source]).toEqual([undefined, undefined, mode === "first" ? "A" : undefined, undefined])
    await next.say("mail.draft.save", { type: "mail.draft", draft: "d1", revision: "m4" })
  } else {
    expect(next.of("mail.draft.save")).toEqual([])
    expect(next.composers()[key]).toBe(local)
  }
  expect(next.of("mail.send")).toEqual([])
  if (mode === "first") {
    next.desk.submit(key)
    await flush()
    const [{ compose }] = next.of("mail.send")
    expect(compose).toMatchObject({ draft: "d1", opened: "m4", text, files: [{ key: "A" }] })
    expect([compose.thread, compose.shown]).toEqual([undefined, undefined])
  }
  expect(next.of("mail.draft.discard")).toEqual([])
})

for (const action of ["add", "cancel"]) for (const proof of ["plain", "reopened", "cold", "wrong", "changed", "unlisted"]) it(`restarts a first upload: ${action}, ${proof}`, async () => {
  const start = () => open("home-a", ["work"], false, true)
  const first = start()
  first.desk.composer("k1", { ...saved, saved: undefined, draft: undefined, base: 0, touched: true })
  await vi.advanceTimersByTimeAsync(1_500)
  await first.say("mail.draft.save", { type: "mail.draft", draft: "d1", revision: "m2", version: 1 })
  const verified = proof === "plain" || proof === "reopened"
  if (proof === "reopened") {
    first.desk.close("k1")
    const { thread } = inGmail({ text: "Friday", plain_key: "k1" })
    expect(first.desk.answer({ ...thread, seen: ["m1"], saved: 1, saved_draft: "d1" } as MailThread, "reply")).toBe("k1")
  }
  first.desk.attach("k1", [new File(["first"], "A.pdf", { type: "application/pdf" })])
  await vi.waitFor(() => expect(first.of("mail.attach")).toHaveLength(1))
  await first.say("mail.attach", { type: "mail.attached", key: "A" })
  if (action === "cancel") first.desk.unattach("k1", first.composers().k1.files![0].id)
  first.desk.dispose()
  expect(first.of("mail.draft.save")).toHaveLength(1)
  const next = start()
  const { thread } = inGmail({ text: "Friday", plain_key: proof === "wrong" ? "k2" : verified || proof === "changed" ? "k1" : undefined,
    upload_key: proof === "unlisted" ? "k1" : undefined })
  await vi.advanceTimersByTimeAsync(5_000)
  await next.say("mail.thread", { type: "mail.thread", thread: { ...thread, seen: ["m1"], saved_draft: "d1", saved: proof === "changed" ? 2 : 1 } })
  next.desk.go({ account: "work", id: "t1" })
  await vi.advanceTimersByTimeAsync(2_000)
  const local = next.composers().k1
  expect(local).toMatchObject({ draft: "d1", files: action === "cancel" ? [] : [{ key: "A" }], other: { review: { opened: "m2" } } })
  expect(next.of("mail.draft.save")).toEqual([])
  expect(next.desk.writing.canKeep(local)).toBe(verified)
  next.desk.writing.settle("k1", true)
  await vi.advanceTimersByTimeAsync(2_000)
  expect(next.of("mail.send")).toEqual([])
  expect(next.of("mail.draft.discard")).toEqual([])
  if (!verified) return expect(next.of("mail.draft.save")).toEqual([])
  expect(next.of("mail.draft.save")).toMatchObject([{ opened: "m2", base: 1, compose: { draft: "d1", text: "Friday" } }])
  expect(next.of("mail.draft.save")[0].compose.files?.map(({ key }: { key: string }) => key)).toEqual(action === "cancel" ? undefined : ["A"])
  await next.say("mail.draft.save", { type: "mail.draft", draft: "d1", revision: "m3", version: 2 })
  expect(next.of("mail.draft.discard")).toEqual([])
})

for (const action of ["unchanged", "add", "swap", "remove"]) for (const source of ["same", "changed", "other", "cold", ...(action === "remove" ? ["id only"] : [])]) it(`reviews an unsaved upload after restart: ${action}, ${source}`, async () => {
  const start = () => open("home-a", ["work"], false, true)
  const matches = source === "same" || source === "id only"
  const first = start()
  const a = { id: "local", key: "A", name: "A.pdf", mime: "application/pdf", size: 10 }
  const b = { ...a, id: "added", key: "B", name: "B.pdf" }
  const files = action === "unchanged" ? [a] : action === "add" ? [a, b] : action === "swap" ? [b] : []
  first.desk.composer("k1", { ...saved, opened: "m2", base: 1, files: [a] })
  first.desk.composer("k1", { files, touched: true })
  first.desk.dispose()
  const next = start()
  const { thread } = inGmail({ text: "Friday", id: source === "changed" ? "m3" : "m2",
    files: [{ id: "gmail", name: a.name, mime: a.mime, size: 10 }], upload_key: matches ? "k1" : source === "other" ? "k2" : undefined })
  await vi.advanceTimersByTimeAsync(5_000)
  await next.say("mail.thread", { type: "mail.thread", thread: { ...thread, seen: ["m1"], saved_draft: "d1", saved: source === "changed" ? 2 : 1 } })
  next.desk.go({ account: "work", id: "t1" })
  await vi.advanceTimersByTimeAsync(2_000)
  const local = next.composers().k1
  expect(local).toMatchObject({ draft: "d1", files, other: { review: { kept: [{ name: a.name }] } } })
  expect(next.desk.writing.canKeep(local)).toBe(matches)
  expect(next.of("mail.draft.save")).toEqual([])
  next.desk.writing.settle("k1", true)
  await vi.advanceTimersByTimeAsync(2_000)
  expect(next.of("mail.send")).toEqual([])
  expect(next.of("mail.draft.discard")).toEqual([])
  if (!matches) {
    expect(next.of("mail.draft.save")).toEqual([])
    next.desk.dispose()
    const back = start().composers().k1
    expect(back).toMatchObject({ files, draft: "d1", other: { review: null } })
    expect(back.opened).toBeUndefined()
    return
  }
  const [save] = next.of("mail.draft.save")
  expect(save).toMatchObject({ opened: "m2", compose: { shown: ["m1"] } })
  if (action === "remove") {
    expect(save.compose.draft).toBeUndefined()
    if (source === "same") {
      await next.say("mail.draft.save", { type: "mail.draft", draft: "d2", revision: "m4", version: 2 })
      expect(next.of("mail.draft.discard")).toMatchObject([{ draft: "d1", opened: "m2" }])
      expect(next.composers().k1).toMatchObject({ draft: "d2", opened: "m4", files: [] })
      return
    }
    await next.say("mail.draft.save", { type: "mail.draft", draft: "d2" })
    expect(next.composers().k1).toMatchObject({ draft: "d1", files, other: { review: null } })
    expect(next.of("mail.draft.discard")).toEqual([])
  } else {
    expect(save.compose.draft).toBe("d1")
    expect(save.compose.files.map((file: { key: string }) => file.key)).toEqual(files.map((file) => file.key))
  }
})

for (const mode of ["ack", "same IDs", "refusal", "dismiss", "stale"]) for (const kind of ["all", "reply"] as const) it(`reopens a closing PDF with ${kind}: ${mode}`, async () => {
  const { desk, of, say, composers } = open("home-a", ["work"], false, true)
  const file = { id: "a", key: "A", name: "A.pdf", mime: "application/pdf", size: 5 }
  const cc = ["group@example.com"]
  const read = async (seen: string[]) => {
    const { thread } = inGmail({ text: "Friday", files: [file] })
    const group = { ...thread, seen, saved_draft: "d1", saved: 1 } as MailThread
    group.messages[0].cc = [{ name: "Group", email: cc[0] }]
    await say("mail.thread", { type: "mail.thread", thread: group })
    return group
  }
  desk.composer("k1", { ...saved, opened: "m2", files: [file], base: 1 })
  desk.go({ account: "work", id: "t1" })
  await read(["m1"])
  desk.composer("k1", { text: "Saturday", touched: true })
  desk.close("k1")
  const saves = () => of("mail.draft.save")
  expect(saves()).toMatchObject([{ compose: { shown: ["m1"] } }])
  const held = mode === "refusal" || mode === "dismiss"
  if (held) {
    await say("mail.draft.save", { type: "error", error: CHECK_REPLY })
    if (mode === "dismiss") desk.composer("k1", { trouble: undefined })
    desk.close("k1")
    expect(saves()).toHaveLength(1)
  } else void desk.thread("work", "t1", true)
  const shown = mode === "same IDs" ? ["m1"] : ["m1", "m3"]
  const current = await read(shown)
  expect(desk.answer(current, kind)).toBe("k1")
  expect(composers().k1.cc).toEqual(kind === "all" ? cc : [])
  if (!held) await say("mail.draft.save", { type: "mail.draft", draft: "d1", revision: "m4", version: 2 })
  if (mode === "stale") {
    void desk.thread("work", "t1", true)
    await read(["m1", "m3", "m5"])
  }
  await vi.advanceTimersByTimeAsync(2_000)
  expect(saves()).toHaveLength(kind === "all" ? 2 : 1)
  if (kind === "all") {
    expect(saves()[1].compose).toMatchObject({ cc, draft: "d1", opened: held ? "m2" : "m4", shown, files: [{ key: "A" }] })
    if (mode === "stale") {
      await say("mail.draft.save", { type: "error", error: CHECK_REPLY })
      await read(["m1", "m3", "m5"])
      expect(composers().k1.trouble).toBe(CHECK_REPLY)
    } else {
      await say("mail.draft.save", { type: "mail.draft", draft: "d1", revision: "m6", version: 3 })
      expect(composers().k1).toMatchObject({ opened: "m6", saved: "saved", cc })
    }
  }
  expect(of("mail.send")).toEqual([])
  expect(of("mail.draft.discard")).toEqual([])
})

for (const mode of ["add", "last", "delayed", "retry", "close", "failed", "cancel", "newer", "queued", "refused", "during"]) it(`reviews the file edit, not its upload or the preceding save: ${mode}`, async () => {
  const { desk, say, of, composers } = open("home-a", ["work"], false, true)
  const file = { id: "a", key: "A", name: "A.pdf", mime: "application/pdf", size: 5 }
  const read = async (seen: string[]) => {
    const { thread } = inGmail({ text: "Friday", files: [file] })
    await say("mail.thread", { type: "mail.thread", thread: { ...thread, seen, saved_draft: "d1", saved: 1 } })
  }
  desk.composer("k1", { ...saved, opened: "m2", files: [file], base: 1 })
  desk.go({ account: "work", id: "t1" })
  await read(["m1"])
  desk.composer("k1", { text: "Saturday", touched: true })
  await vi.advanceTimersByTimeAsync(1_500)
  const saves = () => of("mail.draft.save")
  expect(saves()[0].compose.shown).toEqual(["m1"])
  const ack = () => say("mail.draft.save", { type: "mail.draft", draft: "d1", revision: "m4", version: 2 })
  const held = ["failed", "cancel", "refused"].includes(mode)
  if (held) await say("mail.draft.save", { type: "error", error: CHECK_REPLY })
  else {
    if (mode !== "queued" && mode !== "during") await ack()
    void desk.thread("work", "t1", true)
  }
  await read(["m1", "m3"])
  if (mode === "last" || mode === "queued") {
    desk.unattach("k1", "a")
    if (mode === "queued") {
      await vi.advanceTimersByTimeAsync(1_500)
      await ack()
    }
  } else {
    desk.attach("k1", [new File(["extra"], "B.pdf", { type: file.mime })])
    if (mode === "during") await ack()
    await vi.waitFor(() => expect(of("mail.attach")).toHaveLength(1))
    if (mode === "cancel") desk.unattach("k1", composers().k1.files![1].id)
    if (mode === "close") desk.close("k1")
    if (!["add", "refused"].includes(mode)) {
      void desk.thread("work", "t1", true)
      await read(["m1", "m3", "m5"])
    }
    if (mode === "newer") desk.composer("k1", { bcc: ["new@example.com"], touched: true })
    await say("mail.attach", mode === "failed" ? { type: "error", error: "Try later" } : { type: "mail.attached", key: "B" })
  }
  await vi.advanceTimersByTimeAsync(2_000)
  if (mode === "cancel" || mode === "failed") {
    expect(composers().k1.trouble).toBe(CHECK_REPLY)
    expect(saves()).toHaveLength(1)
    return
  }
  if (mode === "retry") {
    await say("mail.draft.save", { type: "error", error: "Try later" })
    await vi.advanceTimersByTimeAsync(5_000)
  }
  expect(saves()).toHaveLength(mode === "retry" ? 3 : 2)
  for (const save of saves().slice(1)) {
    expect(save.compose.shown).toEqual(mode === "newer" ? ["m1", "m3", "m5"] : ["m1", "m3"])
    expect(save.opened).toBe(held ? "m2" : "m4")
  }
  expect(of("mail.send")).toEqual([])
  expect(of("mail.draft.discard")).toEqual([])
})

for (const mode of ["hold", "edited", "unread", "retry"]) it(`keeps the PDF review when Close queues an autosave already in flight: ${mode}`, async () => {
  const { desk, say, of, composers } = open("home-a", ["work"], false, true)
  const pdf = { id: "pdf", name: "A.pdf", mime: "application/pdf", size: 5 }
  const bcc = ["lee@example.com"]
  const saves = () => of("mail.draft.save")
  const read = async (fresh: boolean) => {
    const { thread } = inGmail({ text: "Friday", files: [pdf], ...(fresh && { id: "m4", bcc: [{ email: bcc[0] }] }) })
    const copy = { ...thread, seen: fresh ? ["m1", "m3"] : ["m1"], saved: fresh ? 2 : 1, saved_draft: "d1" } as MailThread
    if (fresh) copy.messages.push({ ...copy.messages[0], id: "m3", text: "Wait" })
    await say("mail.thread", { type: "mail.thread", thread: copy })
    return copy
  }
  desk.composer("k1", { ...saved, files: [{ ...pdf, key: "A" }], opened: "m2", base: 1 })
  desk.go({ account: "work", id: "t1" })
  await read(false)
  desk.composer("k1", { bcc, touched: true })
  await vi.advanceTimersByTimeAsync(1_500)
  desk.close("k1")
  expect(saves()).toMatchObject([{ opened: "m2", compose: { bcc, shown: ["m1"] } }])
  await say("mail.draft.save", { type: "mail.draft", draft: "d1", revision: "m4", version: 2 })
  expect(saves()).toHaveLength(2)
  expect(saves()[1]).toMatchObject({ opened: "m4", base: 2, compose: { bcc, shown: ["m1"], files: [{ key: "A" }] } })
  expect(saves()[1].compose.shown).toBe(saves()[0].compose.shown)
  const edit = () => desk.composer("k1", { text: "Saturday", touched: true })
  if (mode === "edited") {
    void desk.thread("work", "t1", true)
    const copy = await read(true)
    desk.resume(copy, copy.messages[1])
    edit()
  } else if (mode === "unread") {
    desk.go({ account: "work", id: "t1" }, undefined, true)
    desk.composer("k1", { text: "Not reviewed", touched: true })
  }
  await say("mail.draft.save", { type: "error", error: mode === "retry" ? "Try later" : CHECK_REPLY })
  await vi.advanceTimersByTimeAsync(10_000)
  if (mode === "hold" || mode === "unread") {
    expect(saves().map((one) => one.compose.shown)).toEqual([["m1"], ["m1"]])
    expect(composers().k1).toMatchObject({ trouble: CHECK_REPLY, reviewRequired: true, opened: "m4", bcc })
    const copy = await read(true)
    desk.touch()
    desk.close("k1")
    desk.resume(copy, copy.messages[1])
    desk.composer("k1", { bcc: [...bcc], touched: true })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(saves()).toHaveLength(2)
    expect(composers().k1.reviewRequired).toBe(true)
    edit()
    await vi.advanceTimersByTimeAsync(1_500)
  }
  expect(saves()).toHaveLength(3)
  expect(saves()[2]).toMatchObject({ opened: "m4", base: 2, compose: { draft: "d1", bcc, files: [{ key: "A" }],
    text: mode === "retry" ? "Friday" : "Saturday", shown: mode === "retry" ? ["m1"] : ["m1", "m3"] } })
  await say("mail.draft.save", { type: "mail.draft", draft: "d1", revision: "m5", version: 3 })
  await vi.advanceTimersByTimeAsync(10_000)
  expect(saves()).toHaveLength(3)
  expect(of("mail.send")).toEqual([])
  expect(of("mail.draft.discard")).toEqual([])
})

for (const mode of ["commit", "close", "close retry", "ack", "queued", "stale", "cancel", "retry"]) it(`separates raw input from the edit being saved: ${mode}`, async () => {
  const { desk, say, of, composers } = open("home-a", ["work"], false, true)
  const file = { id: "a", key: "A", name: "A.pdf", mime: "application/pdf", size: 5 }
  const read = async (seen: string[]) => {
    const { thread } = inGmail({ text: "Friday", files: [file] })
    await say("mail.thread", { type: "mail.thread", thread: { ...thread, seen, saved: 1, saved_draft: "d1" } })
  }
  const edit = (change: Partial<Composer>) => desk.composer("k1", change)
  edit({ ...saved, opened: "m2", files: [file], base: 1 })
  desk.go({ account: "work", id: "t1" })
  await read(["m1"])
  edit({ bcc: ["first@example.com"], touched: true })
  await vi.advanceTimersByTimeAsync(1_500)
  const saves = () => of("mail.draft.save")
  const ack = () => say("mail.draft.save", { type: "mail.draft", draft: "d1", revision: "m4", version: 2 })
  const pending = ["ack", "queued", "cancel"].includes(mode)
  if (!pending) {
    edit({ typing: { cc: "before@example.com" } })
    await say("mail.draft.save", { type: "error", error: CHECK_REPLY })
  } else void desk.thread("work", "t1", true)
  await read(["m1", "m3"])
  const cc = "after@example.com"
  edit({ typing: { cc } })
  if (mode === "queued") {
    edit({ cc: [cc], touched: true })
    edit({ typing: {} })
    await vi.advanceTimersByTimeAsync(1_500)
  }
  if (pending) {
    await ack()
    if (mode !== "queued") expect(composers().k1.saveShown).toBeUndefined()
  }
  void desk.thread("work", "t1", true)
  await read(["m1", "m3", "m5"])
  if (mode === "cancel") {
    edit({ typing: {} })
    await vi.advanceTimersByTimeAsync(2_000)
    expect(saves()).toHaveLength(1)
    return
  }
  if (mode.startsWith("close")) desk.close("k1")
  else if (mode !== "queued") {
    edit({ cc: [cc], touched: true })
    edit({ typing: {} })
    await vi.advanceTimersByTimeAsync(1_500)
  }
  expect(composers().k1.trouble).toBeUndefined()
  expect(composers().k1.typedShown).toBeUndefined()
  const retry = mode.endsWith("retry")
  if (retry || mode === "stale") {
    await say("mail.draft.save", { type: "error", error: retry ? "Try later" : CHECK_REPLY })
    if (mode === "stale") await read(["m1", "m3", "m5"])
    await vi.advanceTimersByTimeAsync(5_000)
  }
  expect(saves()).toHaveLength(retry ? 3 : 2)
  for (const save of saves().slice(1)) expect(save.compose).toMatchObject({ cc: [cc], shown: ["m1", "m3"], opened: pending ? "m4" : "m2" })
  if (mode === "stale") expect(composers().k1.trouble).toBe(CHECK_REPLY)
  expect(of("mail.send")).toEqual([])
})

for (const mode of ["pause", "retry", "close", "queued"]) it(`reopens a parked PDF and pins the entered address through ${mode}`, async () => {
  const start = () => open("home-a", ["work"], false, true)
  const first = start()
  const file = { name: "A.pdf", mime: "application/pdf", size: 5 }
  first.desk.composer("k1", { ...saved, opened: "m2", base: 1, files: [{ ...file, id: "local", key: "A" }] })
  first.desk.dispose()
  const { desk, say, of, composers } = start()
  const read = (seen: string[]) => {
    const { thread } = inGmail({ text: "Friday", files: [{ ...file, id: "pdf" }] })
    return say("mail.thread", { type: "mail.thread", thread: { ...thread, seen, saved_draft: "d1", saved: 1 } })
  }
  await vi.advanceTimersByTimeAsync(5_000)
  await read(["m1"])
  desk.go({ account: "work", id: "t1" })
  expect(composers().k1.kept?.[0].id).toBe("pdf")
  if (mode === "queued") {
    desk.composer("k1", { text: "Saturday", touched: true })
    await vi.advanceTimersByTimeAsync(1_500)
  }
  desk.composer("k1", { typing: { cc: "lee@example.com" } })
  void desk.thread("work", "t1", true)
  await read(["m1", "m3"])
  if (mode === "close") desk.close("k1")
  else {
    desk.composer("k1", { cc: ["lee@example.com"], touched: true })
    desk.composer("k1", { typing: {} })
    await vi.advanceTimersByTimeAsync(1_500)
  }
  if (mode === "queued") await say("mail.draft.save", { type: "mail.draft", draft: "d1", revision: "m4", version: 2 })
  if (mode === "retry") {
    await say("mail.draft.save", { type: "error", error: "Try again" })
    await vi.advanceTimersByTimeAsync(5_000)
  }
  expect(of("mail.draft.save")).toHaveLength(mode === "retry" || mode === "queued" ? 2 : 1)
  expect(of("mail.draft.save").at(-1)?.compose).toMatchObject({ cc: ["lee@example.com"], draft_files: true, shown: ["m1"] })
  expect(of("mail.send")).toEqual([])
})

for (const action of ["add", "swap", "remove"]) it(`keeps verified uploads across close, reopen, ${action} and restart`, async () => {
  const start = () => open("home-a", ["work"], false, true)
  const first = start()
  const pdf = { name: "A.pdf", mime: "application/pdf", size: 5 }
  first.desk.composer("k1", { ...saved, draft: undefined, saved: undefined, base: 0, touched: true })
  first.desk.attach("k1", [new File(["first"], pdf.name, { type: pdf.mime })])
  await vi.waitFor(() => expect(first.of("mail.attach")).toHaveLength(1))
  await first.say("mail.attach", { type: "mail.attached", key: "A" })
  await vi.advanceTimersByTimeAsync(1_500)
  await first.say("mail.draft.save", { type: "mail.draft", draft: "d1", revision: "m2", version: 1 })
  first.desk.close("k1")
  expect(first.composers()).toEqual({})
  const { thread } = inGmail({ text: "Friday", upload_key: "k1", files: [{ ...pdf, id: "pdf" }] })
  const read = { ...thread, seen: ["m1"], saved: 1, saved_draft: "d1" } as MailThread
  const key = first.desk.answer(read, "reply")!
  const a = first.composers()[key].files![0]
  if (action !== "remove") {
    first.desk.attach(key, [new File(["extra"], "B.pdf", { type: pdf.mime })])
    await vi.waitFor(() => expect(first.of("mail.attach")).toHaveLength(2))
    await first.say("mail.attach", { type: "mail.attached", key: "B" })
  }
  if (action !== "add") first.desk.unattach(key, a.id)
  first.desk.dispose()
  const next = start()
  await vi.advanceTimersByTimeAsync(5_000)
  await next.say("mail.thread", { type: "mail.thread", thread: read })
  next.desk.go({ account: "work", id: "t1" })
  const mine = next.composers()[key]
  expect(mine.files!.map((one) => one.key)).toEqual(action === "add" ? ["A", "B"] : action === "swap" ? ["B"] : [])
  expect(next.desk.writing.canKeep(mine)).toBe(true)
  expect(next.of("mail.draft.save")).toHaveLength(0)
  next.desk.writing.settle(key, true)
  await vi.advanceTimersByTimeAsync(1_500)
  expect(next.of("mail.draft.save")).toMatchObject([{ opened: "m2", compose: { shown: ["m1"] } }])
  expect(next.of("mail.draft.discard")).toEqual([])
})

it("does not resume another composer's key even for the same upload details", async () => {
  const { desk, say, composers } = open("home-a", ["work"], false, true)
  const pdf = { name: "A.pdf", mime: "application/pdf", size: 5 }
  desk.composer("k1", { ...saved, files: [{ ...pdf, id: "local", key: "A" }], touched: true })
  await vi.advanceTimersByTimeAsync(1_500)
  await say("mail.draft.save", { type: "mail.draft", draft: "d1", revision: "m2", version: 1 })
  desk.close("k1")
  const { thread } = inGmail({ text: "Friday", upload_key: "different", files: [{ ...pdf, id: "pdf" }] })
  const key = desk.answer({ ...thread, seen: ["m1"], saved: 1, saved_draft: "d1" } as MailThread, "reply")!
  expect(composers()[key].files?.[0].key).toBe("A")
  expect(["k1", "different"]).not.toContain(key)
})

for (const whole of [true, false]) it(`rejoins a parked upload only as the current Gmail file, whole: ${whole}`, async () => {
  const file = { name: "lease.pdf", mime: "application/pdf", size: 5 }
  open().desk.composer("k1", { ...saved, opened: "m1", files: [{ ...file, id: "f", key: "A" }] })
  const next = open()
  await vi.advanceTimersByTimeAsync(5_000)
  await next.say("mail.thread", inGmail({ text: "Friday", files: [{ ...file, id: "B" }], ...(!whole && { clipped: true }) }))
  const current = next.composers().k1
  if (whole) {
    expect(current).toMatchObject({ draft: "d1", opened: "m2", kept: [{ id: "B" }] })
    expect(current.files).toBeUndefined()
  } else expect(current).toBeUndefined()
  expect(next.of("mail.draft.save")).toEqual([])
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

for (const files of [false, true]) it(`submits the reviewed phone revision from a complete read, files: ${files}`, async () => {
  open().desk.composer("k1", { ...saved, base: 1 })
  const next = open()
  await vi.advanceTimersByTimeAsync(5_000)
  const result = inGmail({ text: "Saturday", files: files ? [{ id: "f", name: "lease.pdf", mime: "application/pdf", size: 5 }] : [] })
  await next.say("mail.thread", { ...result, thread: { ...result.thread, saved: 2, saved_draft: "d1" } })
  expect(next.composers().k1).toMatchObject({ text: "Saturday", draft: "d1", opened: "m2", base: 2 })
  next.desk.submit("k1")
  await flush()
  expect(next.of("mail.send").at(-1)).toMatchObject({ compose: { text: "Saturday", draft: "d1", opened: "m2", base: 2, ...(files && { draft_files: true }) } })
})

for (const primary of [true, false]) it(`waits for the submitted reply's own save, primary: ${primary}`, async () => {
  const { desk, say, of, composers } = open("home-a", ["work"], false, true)
  const files = [{ id: "local", key: "upload", name: "terms.pdf", mime: "application/pdf", size: 5 }]
  const shown = ["m1"]
  desk.composer("k1", { ...saved, opened: "m2", shown, files, ...(primary && { base: 1 }) })
  desk.composer("k1", { text: "First", touched: true })
  await vi.advanceTimersByTimeAsync(2_000)
  await say("mail.draft.save", { type: "mail.draft", draft: "d1", revision: "m3", ...(primary && { version: 2 }) })
  desk.composer("k1", { text: "Second", touched: true })
  await vi.advanceTimersByTimeAsync(2_000)
  expect(of("mail.draft.save")[1].compose).toMatchObject({ draft: "d1", opened: "m3" })
  desk.composer("k1", { text: "Approved", cc: ["lee@example.com"], touched: true })
  desk.submit("k1")
  expect(of("mail.send")).toEqual([])
  expect(composers()).toEqual({})
  shown.push("m5")
  await say("mail.draft.save", { type: "mail.draft", draft: "d1", revision: "m4", ...(primary && { version: 3 }) })
  expect(of("mail.send")).toHaveLength(1)
  const { compose } = of("mail.send")[0]
  expect(compose).toMatchObject({ draft: "d1", opened: "m4", shown: ["m1"], text: "Approved", cc: ["lee@example.com"], files: [{ key: "upload" }] })
  expect(compose.base).toBe(primary ? 3 : undefined)
  expect(of("mail.draft.discard")).toEqual([])
})

for (const restore of [true, false]) for (const undo of [true, false]) it(`an edit after a prior press keeps its own save across the new key, restore: ${restore}, undo: ${undo}`, async () => {
  const draft = { ...words, draft: "d1", opened: "m2", saved: "saved" as const }
  if (restore) {
    const first = open()
    first.desk.composer("k1", draft)
    first.desk.submit("k1")
    first.desk.dispose()
  }
  const t = open()
  if (restore) {
    await t.outbox([])
    expect(t.composers().k1.opened).toBeUndefined()
    expect(t.of("mail.list").some((one) => one.view.label === "DRAFT")).toBe(true)
    const page = t.of("mail.list").find((one) => one.view.label === "DRAFT")!
    t.desk.receive({ id: page.id, type: "mail.page", left: 0, page: { account: "work", rows: [{ account: "work", id: "t1", draft: true, subject: "Dinner" }] } } as unknown as Inbound)
    await flush()
    await t.say("mail.thread", inGmail({ text: words.text }))
    expect(t.composers().k1.other?.review?.opened).toBe("m2")
    t.desk.writing.settle("k1", false)
  } else t.desk.composer("k1", { ...draft, pressed: "same" })
  t.desk.composer("k1", { text: "Saturday?", touched: true })
  expect(t.composers().k1.pressed).toBe("changed")
  await vi.advanceTimersByTimeAsync(2_000)
  expect(t.of("mail.draft.save")[0].compose).toMatchObject({ key: "k1", opened: "m2", draft: "d1" })
  t.desk.submit("k1")
  const key = t.desk.snapshot().outbox[0].key
  expect(key).not.toBe("k1")
  const back = undo && t.desk.takeBack(key)
  expect(t.of("mail.send")).toEqual([])
  await t.say("mail.draft.save", { type: "mail.draft", draft: "d1", revision: "m3" })
  if (back) {
    await back
    expect(t.of("mail.send")).toEqual([])
    const [writer] = Object.values(t.composers())
    expect(writer).toMatchObject({ text: "Saturday?", draft: "d1", opened: "m3" })
    t.desk.submit(writer.key)
  }
  expect(t.of("mail.send")).toMatchObject([{ compose: { draft: "d1", opened: "m3", text: "Saturday?" } }])
  expect(t.of("mail.send")[0].compose.key).not.toBe("k1")
  expect(t.of("mail.draft.discard")).toEqual([])
})

for (const action of ["undo", "again", "conflict", "stopped", "unverified"]) it(`submitting a standalone draft while its second save is pending: ${action}`, async () => {
  const { desk, say, of, composers, sync } = open("home-a", ["work"])
  desk.composer("k1", { ...words, touched: true })
  await vi.advanceTimersByTimeAsync(2_000)
  await say("mail.draft.save", { type: "mail.draft", draft: "d1", revision: "v1" })
  desk.composer("k1", { text: "Saturday", touched: true })
  await vi.advanceTimersByTimeAsync(2_000)
  expect(of("mail.draft.save")[1].compose).toMatchObject({ draft: "d1", opened: "v1" })
  desk.submit("k1")
  const back = action === "undo" && desk.takeBack("k1")
  if (action === "stopped") sync(["work"], true)
  expect(of("mail.send")).toEqual([])
  await say("mail.draft.save", action === "conflict" ? { type: "error", error: "Changed" } : { type: "mail.draft", draft: "d1", revision: action === "unverified" ? undefined : "v2" })
  if (back) {
    await back
    expect(Object.values(composers())).toMatchObject([{ text: "Saturday", draft: "d1", opened: "v2" }])
    expect(desk.snapshot().outbox).toEqual([])
  }
  if (action === "again") {
    await say("mail.send", { type: "error", error: "Not sent" })
    desk.sendAgain("k1")
    expect(of("mail.send").map((one) => one.compose.opened)).toEqual(["v2", "v2"])
  } else expect(of("mail.send")).toEqual([])
})

for (const state of ["original", "changed", "missing"]) it(`never repeats an uncertain file-free replacement after relaunch: ${state}`, async () => {
  const first = open("home-a", ["work"], false, true)
  first.desk.composer("k1", { ...saved, opened: "m2", files: [{ id: "f", key: "A", name: "a.pdf", mime: "application/pdf", size: 5 }] })
  first.desk.unattach("k1", "f")
  first.desk.composer("k1", { text: "Without it", touched: true })
  await vi.advanceTimersByTimeAsync(1_500)
  expect(first.of("mail.draft.save")).toMatchObject([{ opened: "m2" }])
  await first.say("mail.draft.save", { type: "error", error: "Gmail didn't answer" })
  const next = open("home-a", ["work"], false, true)
  const { thread } = inGmail({ draft: "primary", id: "p", text: "Other" })
  thread.messages.push({ ...thread.messages[1], draft: "replacement", id: "new", text: "Without it" } as never)
  if (state !== "missing") thread.messages.push({ ...thread.messages[1], draft: "d1", id: state === "changed" ? "m3" : "m2", text: "Friday", files: [{ id: "A", name: "a.pdf", mime: "application/pdf", size: 5 }] } as never)
  for (let i = 0; i < 2; i++) {
    await vi.advanceTimersByTimeAsync(5_000)
    if (next.of("mail.thread").length > i) await next.say("mail.thread", { type: "mail.thread", thread: { ...thread, saved: 1, saved_draft: "primary" } })
  }
  await vi.advanceTimersByTimeAsync(30_000)
  expect(next.of("mail.draft.save")).toEqual([])
  expect(next.composers().k1).toMatchObject({ draft: "d1", text: "Without it", files: [] })
  expect(next.composers().k1.other).toBeDefined()
  expect(next.of("mail.draft.discard")).toEqual([])
  expect(next.of("mail.send")).toEqual([])
})

it("removing the final upload from a secondary discards only the revision he saved", async () => {
  const { desk, of, say, composers } = open("home-a", ["work"], false, true)
  desk.composer("k1", { ...saved, opened: "m2", touched: true, files: [{ id: "local", key: "upload", name: "terms.pdf", mime: "application/pdf", size: 5 }] })
  await vi.advanceTimersByTimeAsync(2_000)
  await say("mail.draft.save", { type: "mail.draft", draft: "d1", revision: "m3" })
  desk.unattach("k1", composers().k1.files![0].id)
  await vi.advanceTimersByTimeAsync(2_000)
  const replacement = of("mail.draft.save")[1]
  expect([replacement.compose.draft, replacement.compose.files, replacement.compose.text]).toEqual([undefined, undefined, "Friday"])
  await say("mail.draft.save", { type: "mail.draft", draft: "d2", revision: "m5" })
  expect(of("mail.draft.discard")).toMatchObject([{ draft: "d1", opened: "m3" }])
})

for (const primary of [true, false]) it(`keeps an attached upload on its acknowledged reply through another save and Send, primary: ${primary}`, async () => {
  const { desk, of, say, composers } = open("home-a", ["work"], false, true)
  const { thread } = inGmail({ text: "Friday" })
  if (!primary) thread.messages.push({ ...thread.messages[1], draft: "d2", id: "other" } as never)
  const copy = { ...thread, saved: 1, saved_draft: primary ? "d1" : "d2" } as MailThread
  desk.resume(copy, copy.messages[1])
  const [key] = Object.keys(composers())
  desk.attach(key, [new File(["local"], "terms.pdf", { type: "application/pdf" })])
  await vi.waitFor(() => expect(of("mail.attach")).toHaveLength(1))
  await say("mail.attach", { type: "mail.attached", key: "upload" })
  const files = [{ key: "upload", name: "terms.pdf", mime: "application/pdf", size: 5 }]
  for (const step of [0, 1]) {
    if (step) desk.composer(key, { text: "Saturday", touched: true })
    await vi.advanceTimersByTimeAsync(2_000)
    expect(of("mail.draft.save")).toHaveLength(step + 1)
    const { compose, base } = of("mail.draft.save")[step]
    expect(compose).toMatchObject({ draft: "d1", opened: "m" + (2 + step), text: step ? "Saturday" : "Friday", files })
    expect([base, compose.draft_files]).toEqual([primary ? 1 + step : undefined, undefined])
    await say("mail.draft.save", { type: "mail.draft", draft: "d1", revision: "m" + (3 + step), ...(primary && { version: 2 + step }) })
  }
  desk.submit(key)
  await flush()
  expect(of("mail.send")).toHaveLength(1)
  const { compose } = of("mail.send")[0]
  expect(compose).toMatchObject({ draft: "d1", opened: "m4", text: "Saturday", files })
  expect([compose.base, compose.draft_files]).toEqual([primary ? 3 : undefined, undefined])
})

it("does not detach and silently lose a missing secondary's Gmail files", async () => {
  const kept = [{ id: "f", name: "lease.pdf", mime: "application/pdf", size: 5 }]
  open().desk.composer("k1", { ...saved, kept, touched: true, text: "Friday at seven" })
  const next = open()
  for (let i = 0; i < 2; i++) {
    await vi.advanceTimersByTimeAsync(5_000)
    await next.say("mail.thread", inGmail({ draft: "other", text: "Primary" }))
  }
  expect(next.composers().k1).toMatchObject({ text: "Friday at seven", draft: "d1", kept, other: { review: null, missing: true } })
  next.desk.writing.settle("k1", true)
  next.desk.submit("k1")
  await vi.advanceTimersByTimeAsync(8_000)
  expect(next.sent.filter((m) => ["mail.draft.save", "mail.draft.discard", "mail.send"].includes(m.type))).toEqual([])
})

it("requires new files after Mail retires a secondary while he is editing, even after reopening", async () => {
  const kept = [{ id: "f", name: "lease.pdf", mime: "application/pdf", size: 5 }]
  const first = open()
  first.desk.composer("k1", { ...saved, kept, touched: true, opened: "m2", text: "Changed locally" })
  first.desk.receive({ type: "mail.replied", account: "work", thread: "t1", draft: "d1" } as Inbound)
  for (const page of [first, open()]) {
    const [current] = Object.values(page.composers())
    expect(current).toMatchObject({ text: "Changed locally", kept, other: { review: null, missing: true } })
    page.desk.submit(current.key)
    await vi.advanceTimersByTimeAsync(8_000)
    expect(page.sent.filter((m) => ["mail.draft.save", "mail.draft.discard", "mail.send"].includes(m.type))).toEqual([])
  }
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

for (const offline of [false, true]) it(`removing the last upload survives another restart before autosave, offline: ${offline}`, async () => {
  const first = open()
  const compose = { key: "k1", account: "work", to: words.to, subject: words.subject, text: words.text, draft: "d1", opened: "m1", files: [{ name: "lease.pdf", mime: "application/pdf", size: 5, key: "A" }] }
  await first.outbox([], { key: compose.key, state: "failed", compose })
  first.desk.reopen(compose.key)
  await flush()
  const [writer] = Object.values(first.composers())
  if (offline) first.desk.sync({ connection: "offline", features: ["mail.v1"], apps: [gmail("work", "home")], loaded: { apps: true } as never, settings: null as never })
  first.desk.unattach(writer.key, writer.files![0].id)
  first.desk.dispose()
  const next = open()
  await vi.advanceTimersByTimeAsync(6_000)
  const save = next.of("mail.draft.save")
  expect(save).toHaveLength(1)
  expect([save[0].compose.draft, save[0].compose.files]).toEqual([undefined, undefined])
  await next.say("mail.draft.save", { type: "mail.draft", draft: "d2", revision: "m3" })
  expect(next.of("mail.draft.discard")).toEqual([])
  expect(next.composers()[writer.key]).toMatchObject({ draft: "d2", opened: "m3" })
})

for (const reply of [false, true]) for (const keep of [true, false]) it(`waits for a choice on pending edits, reply: ${reply}, keep: ${keep}`, async () => {
  const first = open()
  first.desk.composer("k1", { ...(reply ? saved : words), draft: "d1", opened: "m1", saved: "saved", touched: true, text: "Pending" })
  first.desk.dispose()
  const next = open()
  await vi.advanceTimersByTimeAsync(5_000)
  expect(next.of("mail.draft.save")).toEqual([])
  if (!reply) {
    const asked = next.of("mail.list").find((message) => message.view.label === "DRAFT")!
    next.desk.receive({ id: asked.id, type: "mail.page", left: 0, page: { account: "work", next: "more", rows: [{ id: "t1", account: "work", subject: "Dinner", draft: true }] } } as unknown as Inbound)
    await flush()
  }
  await next.say("mail.thread", inGmail({ text: "In Gmail" }))
  await vi.advanceTimersByTimeAsync(2_000)
  expect(next.composers().k1).toMatchObject({ text: "Pending", other: { text: "In Gmail" } })
  next.desk.submit("k1")
  expect(next.of("mail.send")).toEqual([])
  expect(next.of("mail.draft.save")).toEqual([])
  next.desk.writing.settle("k1", keep)
  await vi.advanceTimersByTimeAsync(2_000)
  expect(next.composers().k1).toMatchObject({ text: keep ? "Pending" : "In Gmail", opened: "m2" })
  expect(next.of("mail.draft.save").map((one) => [one.compose.text, one.compose.opened])).toEqual(keep ? [["Pending", "m2"]] : [])
  expect(next.of("mail.draft.discard")).toEqual([])
})

it("does not keep a recovery comparison or take a changed envelope as approval", async () => {
  const first = open()
  first.desk.composer("k1", { ...saved, opened: "m1", touched: true, text: "Pending" })
  first.desk.dispose()
  const next = open()
  await vi.advanceTimersByTimeAsync(5_000)
  await next.say("mail.thread", inGmail({ text: "Phone", bcc: [{ email: "other@example.com" }] }))
  expect(next.composers().k1.other?.text).toBe("Phone")
  next.desk.writing.settle("k1", true)
  await vi.advanceTimersByTimeAsync(2_000)
  expect(next.of("mail.draft.save")).toEqual([])
  expect(next.composers().k1.text).toBe("Pending")
  next.desk.dispose()
  const later = open()
  expect(later.composers().k1.text).toBe("Pending")
  expect(JSON.stringify(later.composers())).not.toMatch(/Phone|other@example.com|m2/)
  await vi.advanceTimersByTimeAsync(5_000)
  await later.say("mail.thread", inGmail({ text: "Updated", bcc: [{ email: "else@example.com" }] }))
  later.desk.writing.settle("k1", false)
  expect(later.composers().k1).toMatchObject({ text: "Updated", bcc: ["else@example.com"], opened: "m2" })
  expect(later.of("mail.draft.save")).toEqual([])
})

for (const outcome of ["stopped", "connected", "removed"]) it(`a cached connection cannot restart autosave before fresh Apps: ${outcome}`, async () => {
  const first = open()
  first.desk.composer("k1", { ...words, touched: true })
  first.desk.dispose()
  const next = open("home-a", outcome === "removed" ? ["home"] : ["work", "home"], true)
  await vi.advanceTimersByTimeAsync(6_000)
  expect(next.of("mail.draft.save")).toEqual([])
  expect(next.composers().k1).toMatchObject({ account: "work", text: words.text })
  const connected = gmail("work", "home")
  if (outcome === "stopped") Object.assign(connected.accounts![0], { status: "needs_auth", stopped_at: NOW })
  next.desk.sync({ connection: "online", features: ["mail.v1"], apps: [outcome === "removed" ? gmail("home") : connected], loaded: { apps: true } as never, settings: null as never })
  await vi.advanceTimersByTimeAsync(2_000)
  expect(next.of("mail.draft.save").map((one) => one.compose.account)).toEqual(outcome === "connected" ? ["work"] : [])
  expect(next.of("mail.draft.discard")).toEqual([])
  if (outcome === "removed") expect(next.composers().k1).toBeUndefined()
  else expect(next.composers().k1.text).toBe(words.text)
})

for (const change of ["none", "new version", "new Cc", "another draft"]) it(`resumes only a verified unchanged plain primary: ${change}`, async () => {
  const first = open()
  first.desk.composer("k1", { ...saved, opened: "m2", base: 7, touched: true, text: "More locally" })
  first.desk.dispose()
  const next = open()
  await vi.advanceTimersByTimeAsync(5_000)
  const answer = inGmail({ text: "Friday", ...(change === "new Cc" && { cc: [{ email: "other@example.com" }] }) })
  Object.assign(answer.thread, { saved: change === "new version" ? 8 : 7, saved_draft: change === "another draft" ? "d2" : "d1" })
  if (change === "another draft") answer.thread.messages.push({ ...answer.thread.messages[1], id: "m3", draft: "d2" } as never)
  await next.say("mail.thread", answer)
  await vi.advanceTimersByTimeAsync(2_000)
  expect(next.composers().k1.text).toBe("More locally")
  expect(next.of("mail.draft.save").map(({ compose }) => [compose.draft, compose.opened, compose.text])).toEqual(change === "none" ? [["d1", "m2", "More locally"]] : [])
  if (change !== "none") expect(next.composers().k1.other?.text).toBe("Friday")
})

it("detaches the unreviewed target after switching away and back before autosave", async () => {
  const first = open()
  first.desk.composer("k1", { ...words, draft: "d1", opened: "m1", saved: "saved", touched: true, text: "More locally" })
  first.desk.dispose()
  const next = open()
  await vi.advanceTimersByTimeAsync(5_000)
  const asked = next.of("mail.list").find((one) => one.view.label === "DRAFT")!
  next.desk.receive({ id: asked.id, type: "mail.page", left: 0, page: { account: "work", rows: [{ id: "t1", account: "work", subject: "Dinner", draft: true }] } } as unknown as Inbound)
  await flush()
  await next.say("mail.thread", inGmail({ text: "V2" }))
  expect(next.composers().k1.other?.text).toBe("V2")
  next.desk.from("k1", "home")
  next.desk.from("k1", "work")
  await vi.advanceTimersByTimeAsync(2_000)
  expect(next.of("mail.draft.save").map(({ compose }) => [compose.key, compose.account, compose.text, compose.draft, compose.opened])).toEqual([["k1", "work", "More locally", undefined, undefined]])
  expect(next.of("mail.draft.discard")).toEqual([])
})

it("cancels a pending autosave when Apps goes stale, until the same mailbox is fresh", async () => {
  const home = open()
  home.desk.composer("k1", { ...words, touched: true })
  await vi.advanceTimersByTimeAsync(1_000)
  home.sync(["work", "home"], true)
  await vi.advanceTimersByTimeAsync(3_000)
  expect(home.of("mail.draft.save")).toEqual([])
  home.sync(["work", "home"])
  await vi.advanceTimersByTimeAsync(2_000)
  expect(home.of("mail.draft.save").map((one) => one.compose.account)).toEqual(["work"])
})

for (const response of ["absent", "another mailbox", "partial", "error", "empty", "removed"]) it(`only a complete Drafts page or confirmed removal can retire parked words: ${response}`, async () => {
  const first = open()
  first.desk.composer("k1", { ...words, draft: "d1", saved: "saved", touched: false })
  first.desk.dispose()
  const stored = () => new Map(new Words("home-a").all<Composer>("mail:")).get("k1")
  expect(stored()?.text).toBe(words.text)
  const next = open()
  await vi.advanceTimersByTimeAsync(5_000)
  if (response === "removed") next.sync(["home"])
  else {
    const drafts = () => next.of("mail.list").filter((one) => one.view.label === "DRAFT")
    expect(drafts()).toHaveLength(1)
    for (const i of [0, 1]) {
      const asked = drafts()[i]
      if (!asked) break
      const page = response === "absent" ? undefined : { account: response === "another mailbox" ? "home" : "work", rows: [], ...(response === "partial" && { next: "more" }), ...(response === "error" && { error: "Later" }) }
      next.desk.receive({ id: asked.id, type: "mail.page", left: 0, page } as unknown as Inbound)
      await vi.advanceTimersByTimeAsync(3_500)
    }
  }
  expect(next.of("mail.draft.discard")).toEqual([])
  expect(stored()?.text).toBe(["empty", "removed"].includes(response) ? undefined : words.text)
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

it.each([false, true])("only changes a restored reply key with confirmation of Undo: %s", async (confirmed) => {
  const first = open()
  const reply: Composer = { ...words, kind: "reply", thread: "a", shown: ["a-1"] }
  first.desk.composer("k1", reply)
  first.desk.submit("k1")
  await flush()
  const original = first.of("mail.commit")[0].compose
  await first.say("mail.commit", { type: "mail.outbox", items: [{ key: "k1", account: "work", state: "held", to: words.to, subject: "Dinner", at: NOW, thread: "a", compose: original }] })
  void first.desk.takeBack("k1")
  await flush()
  const next = open("home-a", ["work"], false, false, false)
  await next.outbox([])
  expect(next.composers().k1).toMatchObject({ text: words.text, pressed: "same" })
  expect(next.of("mail.prepare")).toHaveLength(0)
  next.desk.submit("k1")
  await flush()
  expect(next.of("mail.prepare")).toHaveLength(1)
  expect(next.of("mail.prepare")[0]).toMatchObject({ resume: true, compose: { key: "k1", text: words.text } })
  expect(next.of("mail.commit")).toHaveLength(0)
  await next.say("mail.prepare", { type: "mail.ready", permit: "resume", ...(confirmed && { replacement: "confirmed-replacement" }) })
  const key = confirmed ? "confirmed-replacement" : "k1"
  expect(next.of("mail.commit")).toMatchObject([{ permit: "resume", compose: { ...original, key } }])
  expect(next.desk.snapshot().outbox).toMatchObject([{ key, state: "held" }])
  await next.say("mail.commit", { type: "mail.outbox", items: [], spent: [] })
  expect(next.of("mail.prepare")).toHaveLength(1)
  expect(next.of("mail.commit")).toHaveLength(1)
  expect(next.desk.snapshot().outbox).toMatchObject([{ key, state: "failed" }])
})

it("keeps the original reply identity when an Undo times out and the list is empty", async () => {
  const t = open()
  t.desk.composer("k1", { ...words, kind: "reply", thread: "a", shown: ["a-1"] })
  t.desk.submit("k1")
  await flush()
  const compose = t.of("mail.commit")[0].compose
  await t.say("mail.commit", { type: "mail.outbox", items: [{ key: "k1", account: "work", state: "held", to: words.to, subject: words.subject, at: NOW, compose }] })
  void t.desk.takeBack("k1")
  await vi.advanceTimersByTimeAsync(20_000)
  await t.say("mail.outbox", { type: "mail.outbox", items: [], spent: [] })
  expect(t.composers().k1).toMatchObject({ pressed: "same", text: words.text })
  expect(t.of("mail.prepare")).toHaveLength(1)
  expect(t.of("mail.commit")).toHaveLength(1)
  t.desk.submit("k1")
  await flush()
  expect(t.of("mail.prepare")[1]).toMatchObject({ resume: true, compose: { key: "k1" } })
  expect(t.of("mail.commit")[1].compose.key).toBe("k1")
})

it("Undo before ready leaves the failed reply alone across a window close", async () => {
  const first = open("home-a", ["work"], false, false, false)
  first.desk.composer("k1", { ...words, kind: "reply", thread: "a", shown: ["a-1"] })
  first.desk.submit("k1")
  await first.say("mail.prepare", { type: "mail.ready", permit: "first" })
  const compose = first.of("mail.commit")[0].compose
  const failed: MailOut = { key: "k1", account: "work", thread: "a", state: "failed", at: NOW, to: words.to, subject: words.subject, compose, error: "Not sent" }
  await first.say("mail.commit", { type: "mail.outbox", items: [failed] })
  void first.desk.sendAgain("k1")
  await first.say("mail.thread", { type: "mail.thread", thread: { id: "a", account: "work", messages: [], seen: ["a-1"], labels: [], subject: words.subject } })
  expect(first.of("mail.prepare")).toHaveLength(2)
  const undo = vi.mocked(toast).mock.lastCall![1]!.action as unknown as { label: string; onClick(): void }
  expect(undo.label).toBe("Undo")
  undo.onClick()
  await first.say("mail.prepare", { type: "mail.ready", permit: "late" })
  expect(first.of("mail.commit")).toHaveLength(1)
  expect(first.composers()).toEqual({})
  const next = open("home-a", ["work"], false, false, false)
  expect(next.composers()).toEqual({})
  await next.outbox([], failed)
  expect(next.desk.snapshot().outbox).toEqual([failed])
  expect(next.composers()).toEqual({})
  expect(next.of("mail.prepare")).toEqual([])
  expect(next.of("mail.commit")).toEqual([])
})
