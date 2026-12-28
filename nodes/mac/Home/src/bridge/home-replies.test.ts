// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { CHECK_REPLACEMENT, MAIL_CAPABILITY, ONE_DRAFT, OVER_ERROR } from "@/lib/mail"
import { RemyClient } from "./client"
import { reviewed } from "./reply-bridge.fixture"
import { MailDesk } from "./mail"
import type { FeedItem, Inbound, Outbound } from "./types"

vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn(), dismiss: vi.fn() }) }))

const ana: FeedItem = { id: "gmail:work:t1", app: "gmail", kind: "reply", at: 1, title: "Lunch?", connection_key: "work", conversation: "t1", from: { name: "Ana Lim", handle: "ana@example.com" }, draft: "Remy's words" }
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve()
  await vi.dynamicImportSettled()
}

function open({ features = [MAIL_CAPABILITY, ONE_DRAFT, "feed.send"], mail = true, items = [ana] } = {}) {
  let push!: (message: Inbound) => void
  const accept = reviewed((frame) => push(frame))
  const sent: (Outbound & Record<string, any>)[] = []
  const client = new RemyClient({ send: (m) => { sent.push(m as never); accept(m) }, subscribe: (listener) => { push = listener; return () => {} } })
  client.start()
  push({ type: "connection", state: "online" })
  push({ type: "settings", settings: { epoch: "e", account_key: "a", hotkey: "", apps: [] } } as Inbound)
  push({ type: "features", types: [...features, "gmail.reply.once"] } as Inbound)
  const apps = (id?: string) => push({ type: "apps", id, apps: [{ slug: "gmail", name: "Gmail", status: "connected", accounts: [{ key: "work", account: "me@example.com", status: "connected" }] }] } as Inbound)
  apps()
  push({ type: "feed", items })
  if (mail) client.mail.start(MailDesk)
  const last = (type: string) => sent.filter((m) => m.type === type || (type === "mail.send" && m.type === "mail.commit")).at(-1)!
  const composers = () => Object.values(client.mail.desk!.snapshot().composers)
  const saved = async (answer: Record<string, unknown>) => {
    await vi.advanceTimersByTimeAsync(2_000)
    push({ type: "mail.draft", id: last("mail.draft.save").id, ...answer } as never)
    await flush()
  }
  return { client, push, sent, last, apps, composers, saved, count: (type: string) => sent.filter((m) => m.type === type || (type === "mail.send" && m.type === "mail.commit")).length }
}

beforeEach(() => { vi.useFakeTimers(); localStorage.clear() })
afterEach(() => vi.useRealTimers())

it("writes one message, whether he types on the card or in Mail", async () => {
  const t = open()
  await flush()
  t.client.setReplyDraft(ana.id, "Noon works")
  expect(t.composers()).toMatchObject([{ kind: "reply", account: "work", thread: "t1", to: ["ana@example.com"], text: "Noon works" }])
  await t.saved({ draft: "d1", version: 1 })
  expect(t.last("mail.draft.save").compose).toMatchObject({ thread: "t1", text: "Noon works" })
  t.client.mail.desk!.composer(t.composers()[0].key, { text: "One works", touched: true })
  expect(t.client.state.replyEdits[ana.id]).toBe("One works")
  expect(t.composers()).toHaveLength(1)
})

it("sends the message Mail has, by its key, and takes it out of Mail once it went", async () => {
  const t = open()
  await flush()
  t.client.setReplyDraft(ana.id, "Noon works")
  await t.saved({ draft: "d1", version: 1 })
  const { key } = t.composers()[0]
  const sending = t.client.sendReplies([{ item: ana.id, text: "Noon works" }], "send")
  await flush()
  expect(t.last("feed.commit").replies).toMatchObject([{ item: ana.id, text: "Noon works", key, over: 1 }])
  await vi.advanceTimersByTimeAsync(5_000)
  expect(t.count("mail.draft.save")).toBe(1)
  t.push({ type: "feed", id: t.last("feed.commit").id, sent: [ana.id] })
  await sending
  expect(t.composers()).toEqual([])
})

for (const timing of ["before", "during", "unchanged"]) it(`holds the incoming messages he saw at Send through a pending save: ${timing}`, async () => {
  const t = open({ features: [MAIL_CAPABILITY, ONE_DRAFT, "feed.send", "feed.detail"] })
  await flush()
  const newer = { seen: ["a1", "a2"], messages: [{ from: ana.from, at: 2, text: "Please wait", app: "gmail" }] }
  const detail = async (both: boolean) => {
    t.client.loadFeedDetail(ana.id, true)
    t.push({ type: "feed.detail", id: t.last("feed.detail").id, item: { ...ana, seen: both ? newer.seen : ["a1"], thread: both ? newer.messages : [] } } as never)
    await flush()
  }
  await detail(false)
  t.client.setReplyDraft(ana.id, "Noon works")
  await vi.advanceTimersByTimeAsync(1_550)
  expect(t.count("mail.draft.save")).toBe(1)
  if (timing === "before") await detail(true)
  const press = () => t.client.sendReplies([{ item: ana.id, text: "Noon works" }], "send")
  const pending = press()
  await flush()
  if (timing === "during") await detail(true)
  expect(t.count("feed.commit")).toBe(0)
  t.push({ type: "mail.draft", id: t.last("mail.draft.save").id, draft: "d1", revision: "m1", version: 1 } as never)
  await flush()
  let sending = pending
  if (timing !== "during") {
    expect(t.count("feed.commit")).toBe(1)
    expect(t.last("feed.commit").replies).toMatchObject([{ item: ana.id, text: "Noon works", seen: timing === "before" ? newer.seen : ["a1"], over: 1 }])
  } else {
    expect(t.count("feed.commit")).toBe(0)
    expect(t.client.state.newerMail[ana.id].seen).toEqual(newer.seen)
    await pending
    expect(t.composers()).toMatchObject([{ text: "Noon works", draft: "d1" }])
    expect(t.composers()[0].pressed).toBeUndefined()
    sending = press()
    await flush()
    expect(t.count("feed.commit")).toBe(1)
    expect(t.last("feed.commit").replies).toMatchObject([{ text: "Noon works", seen: newer.seen }])
  }
  t.push({ type: "feed", id: t.last("feed.commit").id, sent: [ana.id] })
  await sending
  expect(t.composers()).toEqual([])
})

for (const field of ["to", "cc", "bcc", "typing", "files", "text", "unchanged"]) it(`rechecks the Mail composer after Home waits for a save: ${field}`, async () => {
  const t = open()
  await flush()
  t.client.setReplyDraft(ana.id, "Noon works")
  await vi.advanceTimersByTimeAsync(1_550)
  const key = t.composers()[0].key
  const sending = t.client.sendReplies([{ item: ana.id, text: "Noon works" }], "send")
  await flush()
  const change = field === "text" ? { text: "Try tomorrow" } : field === "typing" ? { typing: { bcc: "private@" } }
    : field === "files" ? { files: [{ id: "file", name: "terms.pdf", mime: "application/pdf", key: "A", size: 10 }] } : { [field]: ["lee@example.com"] }
  if (field !== "unchanged") t.client.mail.desk!.composer(key, { ...change, ...(field !== "typing" && { touched: true }) })
  t.push({ type: "mail.draft", id: t.last("mail.draft.save").id, draft: "d1", revision: "m1", version: 1 } as never)
  await flush()
  if (t.count("feed.commit")) t.push({ type: "feed", id: t.last("feed.commit").id, sent: [ana.id] })
  await sending
  if (field === "unchanged") {
    expect(t.count("feed.commit")).toBe(1)
    expect(t.composers()).toEqual([])
    return
  }
  expect(t.composers()).toMatchObject([{ key, ...change, opened: "m1", draft: "d1" }])
  expect(t.composers()[0].pressed).toBeUndefined()
  expect(t.count("feed.commit")).toBe(0)
  expect(t.count("mail.send")).toBe(0)
  expect(t.count("mail.draft.discard")).toBe(0)
  expect(t.client.state.errors.send).toBe("Your reply changed in Mail. Check it, then send.")
})

async function pendingRecipient() {
  const t = open()
  await flush()
  t.client.setReplyDraft(ana.id, "Noon works")
  await t.saved({ draft: "d1", revision: "m1", version: 1 })
  const desk = t.client.mail.desk!, key = t.composers()[0].key
  const sending = t.client.sendReplies([{ item: ana.id, text: "Noon works" }], "send")
  await flush()
  const feed = async () => {
    t.push({ type: "feed", id: t.last("feed.commit").id, sent: [ana.id], items: [] } as never)
    await sending
  }
  const replied = () => t.push({ type: "mail.replied", account: "work", thread: "t1", draft: "d1", key } as never)
  return { ...t, desk, key, feed, replied }
}

for (const first of ["feed", "replied"]) for (const wait of ["close", "autosave", "edit", "space"]) it(`an old save error can't consume the next recipient after ${first}: ${wait}`, async () => {
  const t = await pendingRecipient()
  const to = ["lee@example.com"]
  const text = wait === "space" ? "Noon works " : "Noon works"
  t.desk.composer(t.key, wait === "space" ? { text, touched: true } : { to, touched: true })
  await vi.advanceTimersByTimeAsync(2_000)
  const prior = t.last("mail.draft.save")
  expect(prior.compose).toMatchObject({ key: t.key, draft: "d1", text })
  if (wait === "space") t.desk.composer(t.key, { to, touched: true })
  if (first === "feed") await t.feed()
  else t.replied()
  const fresh = t.composers()[0].key
  expect(fresh).not.toBe(t.key)
  const current = wait === "edit" ? ["sam@example.com"] : to
  if (wait === "edit") t.desk.composer(fresh, { to: current, touched: true })
  if (wait === "close") t.desk.close(fresh)
  else await vi.advanceTimersByTimeAsync(2_000)
  expect(t.count("mail.draft.save")).toBe(2)
  t.push({ type: "error", id: prior.id, error: OVER_ERROR.sent } as never)
  await flush()
  if (first === "feed") t.replied()
  else await t.feed()
  expect(t.composers()).toMatchObject([{ key: fresh, to: current, text, base: 0 }])
  await vi.advanceTimersByTimeAsync(2_000)
  expect(t.count("mail.draft.save")).toBe(3)
  const next = t.last("mail.draft.save")
  expect(next).toMatchObject({ base: 0, compose: { key: fresh, to: current, text } })
  expect(next.compose.draft ?? next.compose.opened ?? next.opened).toBeUndefined()
  t.push({ type: "mail.draft", id: next.id, draft: "d2", revision: "m2", version: 2 } as never)
  await flush()
  expect(t.composers()).toMatchObject(wait === "close" ? [] : [{ key: fresh, draft: "d2", opened: "m2", to: current }])
  expect([t.count("feed.commit"), t.count("mail.send"), t.count("mail.draft.discard")]).toEqual([1, 0, 0])
})

for (const first of ["feed", "replied"]) for (const bcc of ["lee@", "lee@example.com", ""]) it(`keeps uncommitted Bcc through ${first}: ${bcc || "cleared"}`, async () => {
  const t = await pendingRecipient()
  t.desk.composer(t.key, { typing: { bcc: bcc || undefined } })
  if (first === "feed") await t.feed()
  t.replied()
  if (first !== "feed") await t.feed()
  await vi.advanceTimersByTimeAsync(2_000)
  expect(t.composers()).toMatchObject(bcc ? [{ text: "Noon works", typing: { bcc }, bcc: [], base: 0 }] : [])
  expect([t.count("feed.commit"), t.count("mail.send"), t.count("mail.draft.save")]).toEqual([1, 0, 1])
  if (bcc) {
    const [writer] = t.composers()
    expect(writer.key).not.toBe(t.key)
    expect(writer.draft ?? writer.opened ?? writer.pressed).toBeUndefined()
    const back = open({ items: [] })
    await flush()
    expect(back.composers()).toMatchObject([{ key: writer.key, text: "Noon works", typing: { bcc }, bcc: [] }])
  }
})
for (const close of ["before", "after"]) it(`keeps a partial Bcc on Close ${close} Home settles`, async () => {
  const t = await pendingRecipient()
  t.desk.composer(t.key, { typing: { bcc: "lee@" } })
  if (close === "before") t.desk.close(t.key)
  await t.feed()
  t.replied()
  if (close === "after") t.desk.close(t.composers()[0].key)
  await vi.advanceTimersByTimeAsync(2_000)
  expect(t.composers()).toMatchObject([{ text: "Noon works", shut: true, typing: { bcc: "lee@" }, bcc: [], base: 0 }])
  expect([t.count("feed.commit"), t.count("mail.send"), t.count("mail.draft.save")]).toEqual([1, 0, 1])
})


for (const commit of ["before", "after"]) it(`uses the queued body revision when To is committed ${commit} its ACK before detail`, async () => {
  const t = open()
  await flush()
  t.client.setReplyDraft(ana.id, "Noon works")
  await t.saved({ draft: "d1", revision: "m1", version: 1 })
  const desk = t.client.mail.desk!, { key } = t.composers()[0]
  const body = async (text: string) => {
    desk.composer(key, { text, touched: true })
    await vi.advanceTimersByTimeAsync(2_000)
  }
  await body("Later")
  const pending = t.last("mail.draft.save")
  await body("Even later")
  expect(t.count("mail.draft.save")).toBe(2)
  const to = ["lee@example.com"]
  desk.composer(key, { typing: { to: "lee@" } })
  t.push({ type: "mail.draft", id: pending.id, draft: "d1", revision: "m2", version: 2 } as never)
  await flush()
  const queued = t.last("mail.draft.save")
  expect(queued).toMatchObject({ base: 2, opened: "m2", compose: { key, draft: "d1", opened: "m2", text: "Even later", to: ["ana@example.com"] } })
  expect(t.composers()[0].typing?.to).toBe("lee@")
  const change = () => desk.composer(key, { to, typing: undefined, touched: true })
  if (commit === "before") change()
  t.push({ type: "mail.draft", id: queued.id, draft: "d1", revision: "m3", version: 3 } as never)
  await flush()
  if (commit === "after") change()
  await vi.advanceTimersByTimeAsync(2_000)
  const save = t.last("mail.draft.save")
  expect(save).toMatchObject({ base: 3, opened: "m3", compose: { key, draft: "d1", opened: "m3", text: "Even later", to } })
  expect(save.compose.shown ?? save.compose.seen).toBeUndefined()
  t.push({ type: "mail.draft", id: save.id, draft: "d1", revision: "m4", version: 4 } as never)
  await flush()
  expect(t.composers()).toMatchObject([{ key, to, text: "Even later", opened: "m4", saved: "saved" }])
  expect([t.count("mail.draft.save"), t.count("feed.commit"), t.count("mail.send")]).toEqual([4, 0, 0])
})

for (const action of ["add", "replace", "remove", "id only", "unconfirmed"]) it(`edits a Home upload before detail: ${action}`, async () => {
  const t = open()
  await flush()
  t.client.setReplyDraft(ana.id, "Noon works")
  await t.saved({ draft: "d1", revision: "m1", version: 1 })
  const desk = t.client.mail.desk!, { key } = t.composers()[0]
  const attach = async (name: string, version: number) => {
    vi.stubGlobal("FileReader", class {
      result = "data:application/pdf;base64,AAAA"
      onload?: () => void
      readAsDataURL() { queueMicrotask(() => this.onload?.()) }
    })
    try {
      desk.attach(key, [new File(["pdf"], name + ".pdf", { type: "application/pdf" })])
      await flush()
    } finally { vi.unstubAllGlobals() }
    const request = t.last("mail.attach")
    expect(request.source).toEqual({ thread: "t1", draft: "d1", opened: "m" + version })
    t.push({ type: "mail.attached", id: request.id, key: name } as never)
    await flush()
  }
  await attach("A", 1)
  await t.saved({ draft: "d1", revision: "m2", version: 2 })
  expect(t.last("mail.draft.save").compose.files).toMatchObject([{ key: "A" }])
  if (action !== "add") desk.unattach(key, t.composers()[0].files![0].id)
  const removing = action === "remove" || action === "id only" || action === "unconfirmed"
  if (!removing) await attach("B", 2)
  await vi.advanceTimersByTimeAsync(2_000)
  const save = t.last("mail.draft.save")
  const expected = action === "add" ? ["A", "B"] : action === "replace" ? ["B"] : []
  expect([save.opened, save.compose.draft, save.base, save.compose.shown ?? save.compose.seen]).toEqual(["m2", removing ? undefined : "d1", removing ? undefined : 2, undefined])
  expect((save.compose.files ?? []).map((one: { key: string }) => one.key)).toEqual(expected)
  const draft = removing ? "d2" : "d1"
  if (action === "unconfirmed") t.push({ type: "error", id: save.id, error: CHECK_REPLACEMENT } as never)
  else t.push({ type: "mail.draft", id: save.id, draft, version: 3, ...(action !== "id only" && { revision: "m3" }) } as never)
  await flush()
  expect([t.count("mail.send"), t.count("feed.commit"), t.count("mail.draft.discard")]).toEqual([0, 0, Number(action === "remove")])
  if (action === "id only" || action === "unconfirmed") {
    await vi.advanceTimersByTimeAsync(60_000)
    expect(t.composers()).toMatchObject([{ key, text: "Noon works", files: [], draft: "d1", opened: "m2", other: { review: null } }])
    expect(t.composers()[0].saved).not.toBe("saved")
    expect(t.count("mail.draft.save")).toBe(3)
    expect([t.count("mail.draft.discard"), t.count("mail.send"), t.count("feed.commit")]).toEqual([0, 0, 0])
    return
  }
  if (removing) {
    const discard = t.last("mail.draft.discard")
    expect(discard).toMatchObject({ draft: "d1", opened: "m2" })
    t.push({ type: "ok", id: discard.id } as never)
  }
  desk.composer(key, { text: "One works", touched: true })
  await t.saved({ draft, revision: "m4", version: 4 })
  expect(t.last("mail.draft.save")).toMatchObject({ base: 3, opened: "m3", compose: { draft, text: "One works", opened: "m3" } })
  expect(t.composers()).toMatchObject([{ key, draft, opened: "m4", saved: "saved" }])
  expect([t.count("mail.draft.save"), t.count("feed.detail"), t.count("mail.send")]).toEqual([4, 0, 0])
})

for (const refused of [true, false]) for (const field of ["to", "bcc"]) it(`edits ${field} after Home autosave before detail, refused ${refused}`, async () => {
  const t = open()
  await flush()
  t.client.setReplyDraft(ana.id, "Noon works")
  await t.saved({ draft: "d1", revision: "m1", version: 1 })
  const { key } = t.composers()[0]
  if (refused) {
    const sending = t.client.sendReplies([{ item: ana.id, text: "Noon works" }], "send")
    await flush()
    t.push({ type: "feed", id: t.last("feed.commit").id, sent: [], failed: [{ item: ana.id, error: "Not sent" }] } as never)
    await sending
  }
  const change = { [field]: ["lee@example.com"] }
  t.client.mail.desk!.composer(key, { ...change, touched: true })
  await vi.advanceTimersByTimeAsync(2_000)
  const save = t.last("mail.draft.save")
  expect(save).toMatchObject({ opened: "m1", base: 1, compose: { key, ...change, draft: "d1", opened: "m1" } })
  expect(save.compose.shown ?? save.compose.seen).toBeUndefined()
  t.push({ type: "mail.draft", id: save.id, draft: "d1", revision: "m2", version: 2 } as never)
  await flush()
  expect(t.composers()).toMatchObject([{ ...change, saved: "saved", opened: "m2" }])
  expect([t.count("feed.commit"), t.count("mail.send"), t.count("mail.draft.save")]).toEqual([Number(refused), 0, 2])
})

for (const edit of ["bcc", "typed bcc", "to queued before ACK", "to autosaved after ACK", "to after dispatch"]) it(`keeps a recipient change across Home Send and autosave: ${edit}`, async () => {
  const t = open()
  await flush()
  t.client.setReplyDraft(ana.id, "Noon works")
  await vi.advanceTimersByTimeAsync(1_550)
  const desk = t.client.mail.desk!, key = t.composers()[0].key
  const first = t.last("mail.draft.save")
  const sending = t.client.sendReplies([{ item: ana.id, text: "Noon works" }], "send")
  await flush()
  const ack = async () => {
    t.push({ type: "mail.draft", id: first.id, draft: "d1", revision: "m1", version: 1 } as never)
    await flush()
  }
  const later = edit === "to after dispatch"
  if (later) await ack()
  const close = edit.includes("bcc")
  const addresses = close ? { to: ["ana@example.com"], bcc: ["lee@example.com"] } : { to: ["lee@example.com"] }
  desk.composer(key, edit === "typed bcc" ? { typing: { bcc: "lee@example.com" } } : { ...addresses, touched: true })
  if (close) desk.close(key)
  if (edit === "to queued before ACK") await vi.advanceTimersByTimeAsync(2_000)
  expect(t.count("mail.draft.save")).toBe(1)
  if (!later) await ack()
  await vi.advanceTimersByTimeAsync(2_000)
  expect(t.count("mail.draft.save")).toBe(2)
  const second = t.last("mail.draft.save")
  expect(second).toMatchObject({ base: 1, opened: "m1", compose: { ...addresses, text: "Noon works", key, draft: "d1" } })
  expect(t.count("feed.commit")).toBe(Number(later))
  if (later) {
    t.push({ type: "error", id: second.id, error: OVER_ERROR.sent } as never)
    await flush()
    t.push({ type: "mail.replied", account: "work", thread: "t1", draft: "d1", key } as never)
    t.push({ type: "feed", id: t.last("feed.commit").id, sent: [ana.id], items: [] } as never)
    await sending
    expect(t.composers()).toMatchObject([{ ...addresses, text: "Noon works", base: 0 }])
    expect(t.composers()[0].key).not.toBe(key)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(t.count("mail.draft.save")).toBe(3)
    const fresh = t.last("mail.draft.save")
    expect(fresh).toMatchObject({ base: 0, compose: { ...addresses, key: t.composers()[0].key, text: "Noon works" } })
    expect(fresh.compose.draft).toBeUndefined()
    expect(fresh.compose.opened).toBeUndefined()
    t.push({ type: "mail.draft", id: fresh.id, draft: "d2", revision: "m2", version: 2 } as never)
  } else {
    expect(t.composers()).toMatchObject([{ ...addresses, text: "Noon works", key }])
    t.push({ type: "mail.draft", id: second.id, draft: "d1", revision: "m2", version: 2 } as never)
    await sending
    expect(t.client.state.errors.send).toBe("Your reply changed in Mail. Check it, then send.")
  }
  await flush()
  expect(t.composers()).toMatchObject(close ? [] : [{ ...addresses, draft: later ? "d2" : "d1", opened: "m2", text: "Noon works" }])
  expect(t.count("mail.send") + t.count("mail.draft.discard")).toBe(0)
  expect(t.count("feed.commit")).toBe(Number(later))
})


it("doesn't send words that changed in Mail after he read them on the card", async () => {
  const t = open()
  await flush()
  t.client.setReplyDraft(ana.id, "Noon works")
  t.client.mail.desk!.composer(t.composers()[0].key, { text: "No", touched: true })
  await t.client.sendReplies([{ item: ana.id, text: "Noon works" }], "send")
  expect(t.count("feed.commit")).toBe(0)
  expect(t.client.state.errors.send).toBe("Your reply changed in Mail. Check it, then send.")
  expect(t.client.state.replyEdits[ana.id]).toBe("No")
  expect(t.composers()[0].pressed).toBeUndefined()
})

it("lets him go on with a reply that didn't go, and not with one that may have", async () => {
  for (const unsure of [false, true]) {
    localStorage.clear()
    const t = open()
    await flush()
    t.client.setReplyDraft(ana.id, "Noon works")
    await t.saved({ draft: "d1", version: 1 })
    const sending = t.client.sendReplies([{ item: ana.id, text: "Noon works" }], "send")
    await flush()
    t.push({ type: "feed", id: t.last("feed.commit").id, sent: [], failed: [{ item: ana.id, error: "No", ...(unsure && { maybe_sent: true }) }] } as never)
    await sending
    expect(t.composers()).toMatchObject([{ text: "Noon works" }])
    expect(t.composers()[0].pressed).toBe(unsure ? "same" : undefined)
  }
})

it("keeps what he typed before Mail was here, and asks when Mail has other words", async () => {
  const t = open({ mail: false })
  t.client.setReplyDraft(ana.id, "From the card")
  expect(t.client.state.replyEdits[ana.id]).toBe("From the card")
  const desk = t.client.mail.start(MailDesk)
  desk.composer("mail-key-1", { key: "mail-key-1", kind: "reply", account: "work", thread: "t1", to: ["ana@example.com"], cc: [], bcc: [], subject: "Re: Lunch?", text: "From Mail", touched: true })
  await flush()
  expect(t.composers()).toMatchObject([{ key: "mail-key-1", text: "From Mail", other: { text: "From the card" } }])
  t.client.settleReply(ana, false)
  expect(t.composers()).toMatchObject([{ text: "From the card" }])
  expect(t.composers()[0].other).toBeUndefined()
  expect(t.client.state.replyEdits[ana.id]).toBe("From the card")
})

it("drops a refused reply from the card and Mail, and keeps words he wrote since as a new one", async () => {
  const t = open()
  await flush()
  t.client.setReplyDraft(ana.id, "Noon works")
  await t.saved({ draft: "d1", version: 1 })
  t.push({ type: "mail.replied", account: "work", thread: "t1", draft: "d1" } as never)
  expect(t.composers()).toEqual([])
  expect(t.client.state.replyEdits).toEqual({})
  t.client.setReplyDraft(ana.id, "Later then")
  await vi.advanceTimersByTimeAsync(2_000)
  t.push({ type: "error", id: t.last("mail.draft.save").id, error: OVER_ERROR.refused } as never)
  await flush()
  expect(t.composers()).toEqual([])
})

it("leaves Home as it was with a brain that keeps no one draft", async () => {
  const t = open({ features: [MAIL_CAPABILITY, "feed.send"] })
  await flush()
  t.client.setReplyDraft(ana.id, "Noon works")
  expect(t.composers()).toEqual([])
  expect(t.client.state.replyEdits[ana.id]).toBe("Noon works")
  void t.client.sendReplies([{ item: ana.id, text: "Noon works" }], "send")
  await flush()
  expect(t.last("feed.commit").replies[0].key).toBeUndefined()
})

const mailReply = { key: "mail-key-1", kind: "reply" as const, account: "work", thread: "t1", to: ["ana@example.com"], cc: [], bcc: [], subject: "Re: Lunch?", text: "From Mail" }
const draftIn = (draft: string, text: string) => ({ id: "m-" + draft, thread: "t1", draft, from: { name: "", email: "me@example.com" }, to: [{ name: "", email: "ana@example.com" }], cc: [], at: 2, labels: ["DRAFT"], text, files: [] })
const thread = (...drafts: object[]) => ({ id: "t1", account: "work", subject: "Lunch?", labels: ["INBOX"], seen: ["m1"], messages: [{ id: "m1", thread: "t1", from: { name: "Ana", email: "ana@example.com" }, to: [{ name: "", email: "me@example.com" }], cc: [], at: 1, labels: ["INBOX"], text: "Lunch?", files: [] }, ...drafts] }) as never

it("asks before what he types on a card takes the place of a reply it couldn't show him", async () => {
  const t = open({ items: [{ ...ana, draft: undefined, saved_reply: { version: 7, thread: "t1" } }] })
  await flush()
  t.client.setReplyDraft(ana.id, "O")
  t.client.setReplyDraft(ana.id, "On my way")
  await vi.advanceTimersByTimeAsync(5_000)
  expect(t.count("mail.draft.save")).toBe(0)
  expect(t.client.state.replyEdits[ana.id]).toBe("On my way")
  expect(t.composers()).toEqual([])
  t.client.settleReply(t.client.state.feed[0], true)
  await vi.advanceTimersByTimeAsync(2_000)
  expect(t.count("mail.draft.save")).toBe(0)
  t.push({ type: "feed", items: [{ ...ana, draft: "From Mail", saved_reply: { version: 7, thread: "t1" } }] })
  await flush()
  expect(t.composers()[0].other?.text).toBe("From Mail")
  expect(t.composers()).toMatchObject([{ text: "On my way", other: { version: 7 } }])
  t.client.settleReply(t.client.state.feed[0], true)
  await vi.advanceTimersByTimeAsync(2_000)
  expect(t.last("mail.draft.save")).toMatchObject({ base: 7, compose: { text: "On my way" } })
})

it("carries a pick he made before Mail was here into Mail, also when he sends at once", async () => {
  for (const send of [false, true]) {
    localStorage.clear()
    const item: FeedItem = { ...ana, draft: "From Mail", saved_reply: { version: 7, thread: "t1" } }
    const t = open({ mail: false })
    t.client.setReplyDraft(ana.id, "On my way")
    t.push({ type: "feed", items: [item] })
    expect(t.client.state.feed[0].draft).toBe("From Mail")
    t.client.settleReply(item, true)
    if (send) {
      void t.client.sendReplies([{ item: ana.id, text: "On my way", over: 7 }], "send")
      await vi.dynamicImportSettled()
      await flush()
      expect(t.last("feed.commit").replies).toMatchObject([{ text: "On my way", key: t.composers()[0].key, over: 7 }])
    } else {
      t.client.mail.start(MailDesk)
      await vi.advanceTimersByTimeAsync(2_000)
      expect(t.last("mail.draft.save")).toMatchObject({ base: 7, compose: { text: "On my way" } })
    }
    expect(t.composers()[0].other).toBeUndefined()
  }
})

it("keeps the words from the card when he closes Mail before he picks", async () => {
  for (const touched of [true, false]) {
    localStorage.clear()
    const t = open({ mail: false })
    t.client.setReplyDraft(ana.id, "From the card")
    const desk = t.client.mail.start(MailDesk)
    desk.composer("mail-key-1", { ...mailReply, touched, ...(!touched && { draft: "d1", saved: "saved" as const, base: 1 }) })
    await flush()
    desk.close("mail-key-1")
    await vi.advanceTimersByTimeAsync(5_000)
    expect(t.composers()).toMatchObject([{ text: "From Mail", other: { text: "From the card" } }])
    expect(desk.answer(thread(), "reply")).toBe("mail-key-1")
    expect(t.composers()[0].shut).toBeUndefined()
  }
})

it("keeps what he adds in Mail while Home's Send is on its way, as a new message", async () => {
  for (const heard of [false, true]) {
    localStorage.clear()
    const t = open()
    await flush()
    t.client.setReplyDraft(ana.id, "Noon works")
    await t.saved({ draft: "d1", version: 1 })
    const { key } = t.composers()[0]
    const sending = t.client.sendReplies([{ item: ana.id, text: "Noon works" }], "send")
    await flush()
    t.client.mail.desk!.composer(key, { text: "Noon works. Bring the contract!", touched: true })
    if (heard) t.push({ type: "mail.replied", account: "work", thread: "t1", draft: "d1", key } as never)
    t.push({ type: "feed", id: t.last("feed.commit").id, sent: [ana.id] })
    await sending
    await vi.advanceTimersByTimeAsync(2_000)
    expect(t.last("mail.draft.save")).toMatchObject({ base: 0, compose: { text: "Noon works. Bring the contract!" } })
    expect(t.last("mail.draft.save").compose.draft).toBeUndefined()
  }
})

it("opens a reply that didn't send again when he presses Reply, and starts another while one is on its way", async () => {
  for (const failed of [true, false]) {
    localStorage.clear()
    const t = open()
    await flush()
    const desk = t.client.mail.desk!
    desk.composer("mail-key-1", { ...mailReply, draft: "d1", saved: "saved", base: 1 })
    desk.submit("mail-key-1")
    await flush()
    if (failed) t.push({ type: "error", id: t.last("mail.send").id, error: "No" } as never)
    await flush()
    const key = desk.answer(thread(draftIn("d1", "From Mail")), "reply")
    expect(t.composers()).toMatchObject([{ key, text: failed ? "From Mail" : "" }])
  }
})

it("saves what he closed soon after the connection is back, also with a save cut off by it", async () => {
  const t = open()
  await flush()
  const desk = t.client.mail.desk!
  desk.composer("mail-key-1", { ...mailReply, touched: true })
  await vi.advanceTimersByTimeAsync(1_600)
  t.push({ type: "connection", state: "offline" } as never)
  desk.composer("mail-key-1", { text: "From Mail, all of it", touched: true })
  desk.close("mail-key-1")
  t.push({ type: "connection", state: "online" } as never)
  await vi.advanceTimersByTimeAsync(3_000)
  expect(t.count("mail.draft.save")).toBe(1)
  expect(t.composers()[0].text).toBe("From Mail, all of it")
  t.apps(t.last("apps.list").id)
  await vi.advanceTimersByTimeAsync(3_000)
  expect(t.count("mail.draft.save")).toBe(2)
  expect(t.last("mail.draft.save").compose.text).toBe("From Mail, all of it")
})

it("saves the address he was still typing when he closed", async () => {
  const t = open()
  await flush()
  const desk = t.client.mail.desk!
  desk.composer("new-key-1", { key: "new-key-1", kind: "new", account: "work", to: ["bob@example.com"], cc: [], bcc: [], subject: "Lunch on Friday", text: "Noon?", card: true, touched: true, typing: { to: "ana@example.com", cc: "not an addr" } })
  desk.close("new-key-1")
  await flush()
  expect(t.last("mail.draft.save").compose).toMatchObject({ to: ["bob@example.com", "ana@example.com"] })
  expect(t.last("mail.draft.save").compose.cc ?? []).toEqual([])
})

it("doesn't put a reply to one person in place of one that goes to more", async () => {
  for (const touched of [false, true]) {
    localStorage.clear()
    const t = open()
    await flush()
    t.client.mail.desk!.composer("mail-key-1", { ...mailReply, kind: "all", cc: ["bob@example.com"], draft: "d1", saved: "saved", base: 1, touched })
    t.push({ type: "feed", items: [{ ...ana, draft: "Just for Ana", saved_reply: { version: 9, thread: "t1", key: "other-key" } }] } as never)
    await flush()
    if (!touched) expect(t.composers()).toEqual([])
    else expect(t.composers()).toMatchObject([{ text: "From Mail", other: { version: 9 } }])
    expect(t.composers()[0]?.other?.text).toBeUndefined()
  }
})

it("opens one of several drafts in a conversation without taking the others' place", async () => {
  const t = open()
  await flush()
  const desk = t.client.mail.desk!, several = { ...(thread(draftIn("d1", "To Ana"), draftIn("d2", "To the lawyer")) as object), saved: 4 } as never
  const key = desk.answer(several, "reply")!
  expect(t.composers()).toMatchObject([{ key, draft: "d2", text: "To the lawyer" }])
  desk.composer(key, { text: "To the lawyer, again", touched: true })
  await vi.advanceTimersByTimeAsync(2_000)
  expect(t.last("mail.draft.save").compose.draft).toBe("d2")
  expect(t.last("mail.draft.save").base).toBeUndefined()
})

const next: FeedItem = { ...ana, id: "gmail:work:m2", at: 50, draft: undefined }
const elsewhere = (version: number, item = ana) => ({ type: "feed", items: [{ ...item, draft: "Rewritten elsewhere", saved_reply: { version, thread: "t1", key: "other-key" } }] }) as never

/** He sends from Home, and adds words in Mail while it goes. */
async function addsWhileSending() {
  localStorage.clear()
  const t = open()
  await flush()
  t.client.setReplyDraft(ana.id, "Noon works")
  await t.saved({ draft: "d1", version: 1 })
  const used = t.composers()[0].key
  const sending = t.client.sendReplies([{ item: ana.id, text: "Noon works" }], "send")
  await flush()
  t.client.mail.desk!.composer(used, { text: "Bring the contract too", touched: true })
  const goes = async () => {
    t.push({ type: "mail.replied", account: "work", thread: "t1", draft: "d1", key: used } as never)
    t.push({ type: "feed", id: t.last("feed.commit").id, sent: [ana.id], items: [] } as never)
    await sending
  }
  return { ...t, used, goes }
}

it("sends what he adds while Home's Send is on its way under a key of its own", async () => {
  const t = await addsWhileSending()
  await t.goes()
  await t.saved({ draft: "d2", version: 2 })
  expect(t.composers()).toMatchObject([{ text: "Bring the contract too", draft: "d2", base: 2 }])
  const { key } = t.composers()[0]
  expect(key).not.toBe(t.used)
  t.push({ type: "feed", items: [{ ...next, draft: "Bring the contract too", saved_reply: { version: 2, thread: "t1", key } }] } as never)
  await flush()
  const sending = t.client.sendReplies([{ item: next.id, text: "Bring the contract too" }], "send2")
  await flush()
  expect(t.last("feed.commit").replies).toMatchObject([{ key, over: 2 }])
  t.push({ type: "feed", id: t.last("feed.commit").id, sent: [], failed: [{ item: next.id, error: "Someone wrote since" }] } as never)
  await sending
  t.client.mail.desk!.submit(key)
  await flush()
  expect(t.last("mail.send").compose).toMatchObject({ key, text: "Bring the contract too" })
})

it("keeps what he added when the connection drops during its own Send from Home", async () => {
  const t = await addsWhileSending()
  await t.goes()
  await t.saved({ draft: "d2", version: 2 })
  t.push({ type: "feed", items: [{ ...next, saved_reply: { version: 2, thread: "t1", key: t.composers()[0].key } }] } as never)
  await flush()
  t.client.setReplyDraft(next.id, "Bring the contract and the annex")
  void t.client.sendReplies([{ item: next.id, text: "Bring the contract and the annex" }], "send2")
  await flush()
  t.push({ type: "connection", state: "offline" } as never)
  t.push({ type: "connection", state: "online" } as never)
  await flush()
  const { id, keys = [] } = t.last("mail.outbox")
  t.push({ type: "mail.outbox", id, items: [], spent: keys.filter((one: string) => one === t.used), over: [] } as never)
  await flush()
  expect(t.composers()).toMatchObject([{ text: "Bring the contract and the annex" }])
})

it("lets what he added go once he has rewritten and sent it in another window", async () => {
  const t = await addsWhileSending()
  await t.goes()
  await t.saved({ draft: "d2", version: 2 })
  t.push(elsewhere(3, next))
  await flush()
  expect(t.composers()).toMatchObject([{ text: "Rewritten elsewhere", base: 3 }])
  t.push({ type: "mail.replied", account: "work", thread: "t1", draft: "d2", key: "other-key" } as never)
  const saves = t.count("mail.draft.save")
  await vi.advanceTimersByTimeAsync(5_000)
  expect(t.composers()).toEqual([])
  expect(t.count("mail.draft.save")).toBe(saves)
})

it("goes on in the draft a save made of what he added, when Home's Send ends before that save", async () => {
  const t = await addsWhileSending()
  await vi.advanceTimersByTimeAsync(1_600)
  const save = t.last("mail.draft.save")
  expect(save.compose.text).toBe("Bring the contract too")
  await t.goes()
  t.push({ type: "mail.draft", id: save.id, draft: "d2", version: 2 } as never)
  await flush()
  t.push({ type: "feed", items: [{ ...next, draft: "Bring the contract too", saved_reply: { version: 2, thread: "t1", key: t.used } }] } as never)
  await flush()
  expect(t.composers()).toMatchObject([{ text: "Bring the contract too", draft: "d2", base: 2 }])
  expect(t.composers()[0].other).toBeUndefined()
  await vi.advanceTimersByTimeAsync(2_000)
  expect(t.last("mail.draft.save")).toMatchObject({ base: 2, compose: { key: t.composers()[0].key, draft: "d2" } })
  expect(t.count("mail.draft.discard")).toBe(0)
})

it("opens the draft Home shows among several, and asks when another window has changed it", async () => {
  const t = open()
  await flush()
  const desk = t.client.mail.desk!, several = { ...(thread(draftIn("d1", "To Ana"), draftIn("d2", "To the lawyer")) as object), saved: 4, saved_draft: "d1" } as never
  const key = desk.answer(several, "reply")!
  expect(t.composers()).toMatchObject([{ key, draft: "d1", text: "To Ana", base: 4 }])
  desk.composer(key, { text: "To Ana. Best", touched: true })
  t.push(elsewhere(9))
  await flush()
  expect(t.composers()).toMatchObject([{ text: "To Ana. Best", other: { version: 9, text: "Rewritten elsewhere" } }])
})

it("keeps the card's words for his pick whatever becomes of the reply in Mail", async () => {
  for (const what of ["newer", "newer to more", "newer while he types", "sent", "sent while he types"]) {
    localStorage.clear()
    const t = open({ mail: false })
    t.client.setReplyDraft(ana.id, "From the card")
    const desk = t.client.mail.start(MailDesk)
    desk.composer("mail-key-1", { ...mailReply, draft: "d1", saved: "saved", base: 1 })
    await flush()
    expect(t.composers()[0].other).toEqual({ text: "From the card" })
    if (what.endsWith("types")) desk.composer("mail-key-1", { text: "From Mail, and more", touched: true })
    if (what === "newer to more") t.push({ type: "feed", items: [{ ...ana, draft: undefined, saved_reply: { version: 9, thread: "t1", key: "other-key" } }] } as never)
    else if (what.startsWith("newer")) t.push(elsewhere(9))
    else t.push({ type: "mail.replied", account: "work", thread: "t1", draft: "d1", key: "mail-key-1" } as never)
    await flush()
    const [one, ...rest] = t.composers()
    expect.soft(rest, what).toEqual([])
    expect.soft([one.text, one.other], what).toEqual({
      newer: ["Rewritten elsewhere", { text: "From the card" }], "newer to more": ["From the card", { version: 9 }], "newer while he types": ["From Mail, and more", { text: "From the card" }],
      sent: ["From the card", undefined], "sent while he types": ["From Mail, and more", { text: "From the card" }],
    }[what])
    expect.soft(one.key === "mail-key-1", what).toBe(what.startsWith("newer"))
  }
})

it("lets him keep his words over the verified plain alternative Home actually shows", async () => {
  const item = { ...ana, draft: undefined, saved_reply: { version: 9, thread: "t1", alternative: "From Gmail" } }
  const t = open({ items: [item] })
  await flush()
  t.client.setReplyDraft(ana.id, "From the card")
  await vi.advanceTimersByTimeAsync(2_000)
  expect(t.count("mail.draft.save")).toBe(0)
  expect(t.composers()[0].other).toMatchObject({ text: "From Gmail", version: 9 })
  t.client.settleReply(item, true)
  await vi.advanceTimersByTimeAsync(2_000)
  expect(t.count("mail.draft.save")).toBe(1)
  expect(t.last("mail.draft.save")).toMatchObject({ base: 9, compose: { text: "From the card" } })
  expect(t.last("mail.draft.save").compose.draft).toBeUndefined()
})

it("lets him choose the plain alternative carried with an empty detail draft", async () => {
  const item = { ...ana, draft: "", saved_reply: { version: 9, thread: "t1", alternative: "From Gmail" } }
  const t = open({ items: [item] })
  await flush()
  t.client.setReplyDraft(ana.id, "From the card")
  expect(t.composers()[0].other).toEqual({ version: 9, text: "From Gmail" })
  t.client.settleReply(item, true)
  await vi.advanceTimersByTimeAsync(2_000)
  expect(t.last("mail.draft.save")).toMatchObject({ base: 9, compose: { text: "From the card" } })
})

it("restores a visible choice when detail follows a summary of the same version", async () => {
  const item = { ...ana, draft: undefined, saved_reply: { version: 9, thread: "t1" } }
  const t = open()
  await flush()
  t.client.setReplyDraft(ana.id, "From the card")
  t.push({ type: "feed", items: [item] })
  await flush()
  expect(t.composers()[0].other).toEqual({ version: 9 })
  t.client.settleReply(item, true)
  await vi.advanceTimersByTimeAsync(2_000)
  expect(t.count("mail.draft.save")).toBe(0)
  const visible = { ...item, saved_reply: { ...item.saved_reply, alternative: "From Gmail" } }
  t.push({ type: "feed", items: [visible] })
  await flush()
  expect(t.composers()[0].other).toEqual({ version: 9, text: "From Gmail" })
  t.client.settleReply(visible, true)
  await vi.advanceTimersByTimeAsync(2_000)
  expect(t.count("mail.draft.save")).toBe(1)
  expect(t.last("mail.draft.save")).toMatchObject({ base: 9, compose: { text: "From the card" } })
})

it("waits for the actual Gmail words after a version-only conflict, even after another pick", async () => {
  const t = open()
  await flush()
  const desk = t.client.mail.desk!
  desk.composer("mail-key-1", { ...mailReply, draft: "d1", opened: "v1", base: 1, touched: true })
  await t.saved({ draft: "", changed: { version: 2 } })
  expect.soft(desk.writing.canKeep(t.composers()[0])).toBe(false)
  desk.writing.settle("mail-key-1", true)
  await vi.advanceTimersByTimeAsync(2_000)
  expect(t.count("mail.draft.save")).toBe(1)
  expect(t.composers()[0]).toMatchObject({ text: "From Mail", draft: "d1", opened: "v1" })
  const current = draftIn("d1", "From the phone")
  desk.resume(Object.assign(thread(current), { saved: 2 }), current as never)
  await flush()
  expect(t.composers()[0].other).toMatchObject({ text: "From the phone", review: { opened: "m-d1" } })
  desk.writing.settle("mail-key-1", true)
  await vi.advanceTimersByTimeAsync(2_000)
  expect(t.last("mail.draft.save")).toMatchObject({ base: 2, opened: "m-d1", compose: { draft: "d1", text: "From Mail", opened: "m-d1" } })
})

it("uses the newer plain reply he picked over, not the version he originally opened", async () => {
  const t = open()
  await flush()
  const desk = t.client.mail.desk!
  desk.composer("mail-key-1", { ...mailReply, draft: "d1", opened: "v1", base: 1, touched: true })
  t.push(elsewhere(9))
  await vi.advanceTimersByTimeAsync(2_000)
  expect(t.count("mail.draft.save")).toBe(0)
  expect(t.composers()[0].other).toMatchObject({ text: "Rewritten elsewhere", version: 9 })
  t.client.settleReply(t.client.state.feed[0], true)
  await vi.advanceTimersByTimeAsync(2_000)
  const next = t.last("mail.draft.save")
  expect(next).toMatchObject({ base: 9, compose: { draft: "d1", text: "From Mail" } })
  expect([next.opened, next.compose.opened]).toEqual([undefined, undefined])
  t.push({ type: "mail.draft", id: next.id, draft: "d1", revision: "v10", version: 10 } as never)
  await flush()
  desk.composer("mail-key-1", { text: "A newer local edit", touched: true })
  await vi.advanceTimersByTimeAsync(2_000)
  expect(t.last("mail.draft.save")).toMatchObject({ base: 10, compose: { draft: "d1", opened: "v10" } })
})

it("never deletes a draft another window has put newer words in, unless he turned them down", async () => {
  for (const how of ["close", "discard", "from", "kept"] as const) for (const picked of [false, true]) {
    localStorage.clear()
    const t = open()
    await flush()
    const desk = t.client.mail.desk!
    desk.composer("mail-key-1", { ...mailReply, ...(how === "close" && { text: "" }), draft: "d1", opened: "v1", base: 1, touched: true })
    t.push(elsewhere(9))
    await flush()
    expect(t.composers()[0].other).toMatchObject({ version: 9 })
    if (how === "kept") desk.composer("mail-key-1", { kept: [{ id: "f", name: "a.pdf", mime: "application/pdf", size: 1 }] as never })
    if (picked) desk.writing.settle("mail-key-1", true)
    if (how === "from") desk.from("mail-key-1", "home")
    else desk[how === "close" ? "close" : "discard"]("mail-key-1")
    await vi.advanceTimersByTimeAsync(8_000)
    expect.soft(t.sent.filter((m) => m.type === "mail.draft.discard").map((m) => m.draft), how).toEqual(picked ? ["d1"] : [])
    if (picked) expect.soft(t.last("mail.draft.discard"), how).toMatchObject({ opened: "v1" })
    if (how === "from") expect.soft(t.composers()[0].other).toBeUndefined()
  }
})

it("deletes his own draft when he discards it with the card's words still unpicked", async () => {
  const t = open({ mail: false })
  t.client.setReplyDraft(ana.id, "From the card")
  const desk = t.client.mail.start(MailDesk)
  desk.composer("mail-key-1", { ...mailReply, draft: "d1", opened: "v1", saved: "saved", base: 1 })
  await flush()
  desk.discard("mail-key-1")
  await flush()
  expect(t.last("mail.draft.discard")).toMatchObject({ draft: "d1", opened: "v1" })
})

it("leaves an unpinned draft in Gmail until it can be reviewed", async () => {
  const t = open()
  await flush()
  const desk = t.client.mail.desk!
  desk.composer("mail-key-1", { ...mailReply, draft: "d1", saved: "saved", base: 1 })
  desk.discard("mail-key-1")
  await vi.advanceTimersByTimeAsync(8_000)
  expect(t.count("mail.draft.discard")).toBe(0)
})

it("opens a reply he closed before picking when he clicks its draft", async () => {
  const t = open()
  await flush()
  const desk = t.client.mail.desk!
  desk.composer("mail-key-1", { ...mailReply, draft: "d1", base: 1, touched: true })
  t.push(elsewhere(9))
  await flush()
  desk.close("mail-key-1")
  expect(t.composers()).toMatchObject([{ shut: true }])
  desk.resume({ ...(thread(draftIn("d1", "Rewritten elsewhere")) as object), saved: 9 } as never, draftIn("d1", "Rewritten elsewhere") as never)
  expect(t.composers()).toMatchObject([{ key: "mail-key-1", text: "From Mail", other: { text: "Rewritten elsewhere" } }])
  expect(t.composers()[0].shut).toBeUndefined()
})

it("goes on from the save that was still running when he takes a Send back", async () => {
  const t = open()
  await flush()
  const desk = t.client.mail.desk!
  desk.composer("mail-key-1", { ...mailReply, text: "One", draft: "d1", saved: "saved", base: 1 })
  desk.composer("mail-key-1", { text: "One two", touched: true })
  await vi.advanceTimersByTimeAsync(1_600)
  desk.submit("mail-key-1")
  await flush()
  expect(t.count("mail.send")).toBe(0)
  t.push({ type: "mail.draft", id: t.last("mail.draft.save").id, draft: "d1", revision: "v2", version: 2 } as never)
  await flush()
  expect(t.count("mail.send")).toBe(1)
  expect(t.last("mail.send").compose).toMatchObject({ text: "One two", draft: "d1", opened: "v2", base: 2 })
  const { id, compose } = t.last("mail.send")
  t.push({ type: "mail.outbox", id, items: [{ key: "mail-key-1", account: "work", state: "held", to: ["ana@example.com"], subject: "Re: Lunch?", at: Date.now(), due: Date.now() + 9_000, thread: "t1", compose }], spent: [] } as never)
  await flush()
  void desk.takeBack("mail-key-1")
  await flush()
  t.push({ type: "mail.outbox", id: t.last("mail.unsend").id, items: [] } as never)
  await flush()
  expect(t.composers()).toMatchObject([{ text: "One two", draft: "d1", opened: "v2", base: 2 }])
})

it("saves his next reply at once when the connection cut off a discard", async () => {
  const t = open()
  await flush()
  const desk = t.client.mail.desk!
  desk.composer("mail-key-1", { ...mailReply, draft: "d1", opened: "v1", saved: "saved", base: 1 })
  desk.discard("mail-key-1")
  expect(t.last("mail.draft.discard")).toMatchObject({ draft: "d1", opened: "v1" })
  t.push({ type: "connection", state: "offline" } as never)
  desk.composer("mail-key-2", { ...mailReply, key: "mail-key-2", text: "Another", touched: true })
  t.push({ type: "connection", state: "online" } as never)
  await vi.advanceTimersByTimeAsync(3_000)
  expect(t.count("mail.draft.save")).toBe(0)
  expect(t.composers()[0].text).toBe("Another")
  t.apps(t.last("apps.list").id)
  await vi.advanceTimersByTimeAsync(3_000)
  expect(t.last("mail.draft.save")?.compose.text).toBe("Another")
})

it("preserves Send anyway only when pressed, including when Mail supplies the key after a timeout", async () => {
  const t = open()
  await flush()
  const text = "Noon works"
  t.client.setReplyDraft(ana.id, text)
  await t.saved({ draft: "d1", version: 1 })
  const { key } = t.composers()[0]
  const send = (retry?: true) => t.client.sendReplies([{ item: ana.id, text, ...(retry && { retry }) }], "send")
  const first = send()
  await flush()
  expect(t.last("feed.commit").replies[0].retry).toBeUndefined()
  await vi.advanceTimersByTimeAsync(76_000)
  await first
  expect(t.client.maybeSent(ana)).toBe(true)
  await send()
  expect(t.count("feed.prepare")).toBe(1)
  const again = send(true)
  await flush()
  expect(t.count("feed.commit")).toBe(2)
  expect(t.last("feed.commit").replies).toMatchObject([{ item: ana.id, text, key, retry: true, over: 1 }])
  t.push({ type: "feed", id: t.last("feed.commit").id, sent: [ana.id] })
  await again
  expect(t.composers()).toEqual([])
  expect(t.client.maybeSent(ana)).toBe(false)
})
