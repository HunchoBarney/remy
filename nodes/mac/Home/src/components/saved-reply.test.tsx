// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { MotionConfig } from "motion/react"
import { afterEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import { reviewed } from "@/bridge/reply-bridge.fixture"
import type { FeedItem, Inbound, Outbound } from "@/bridge/types"
import { openDetail } from "@/lib/detail"
import { MAIL_EVENT } from "@/lib/mail"
import { RemyProvider } from "@/state"
import { TooltipProvider } from "@/components/ui/tooltip"
import { DetailHost } from "./details"
import { Drafts } from "./drafts"
import { NeedsYou } from "./needs-you"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate
vi.mock("@number-flow/react", () => ({ default: ({ value }: { value: number }) => <span>{value}</span> }))

const remys: FeedItem = { id: "gmail:a", connection_key: "work", conversation: "t1", app: "gmail", kind: "reply", from: { name: "Dana Wu", handle: "dana@acme.test" }, title: "Contract", at: Date.now(), reply_expected: true, draft: "Both changes are fine" }
const his = (version: number, draft?: string): FeedItem => ({ ...remys, draft, saved_reply: { version, thread: "t1" } })

let clean = () => {}
afterEach(() => { act(() => openDetail(null)); clean(); localStorage.clear() })

function mount(item: FeedItem, at: "card" | "opened" | "drafts" | "search") {
  const accept = reviewed((frame) => receive(frame))
  const sent: Outbound[] = []
  let receive!: (message: Inbound) => void
  const client = new RemyClient({ send: (message) => { sent.push(message); accept(message) }, subscribe: (listener) => { receive = listener; return () => {} } })
  client.start()
  const push = (message: Inbound) => act(() => receive(message))
  push({ type: "connection", state: "online" })
  push({ type: "features", types: at === "search" ? ["feed.find", "feed.detail", "gmail.reply.once"] : ["mail.v1", "gmail.reply.once"] })
  push({ type: "apps", id: sent.filter((m) => m.type === "apps.list").at(-1)!.id, apps: [{ slug: "gmail", name: "Gmail", status: "connected" }] })
  const show = (next: FeedItem) => push({ type: "feed", items: [next] })
  if (at === "search") push({ type: "feed", items: [], mail: [] })
  else show(item)
  const el = document.body.appendChild(document.createElement("div"))
  const root = createRoot(el)
  const Page = () => at === "card" ? <NeedsYou cards onSeeAll={() => {}} /> : at === "opened" || at === "search" ? <DetailHost container={document.body} go={() => {}} /> : <Drafts items={client.state.feed} onClose={() => {}} />
  const draw = () => act(() => root.render(<MotionConfig reducedMotion="always"><RemyProvider client={client}><TooltipProvider><Page /></TooltipProvider></RemyProvider></MotionConfig>))
  clean = () => { act(() => root.unmount()); el.remove(); client.dispose() }
  draw()
  if (at === "opened") act(() => openDetail({ kind: "feed", id: item.id }))
  const button = (name: RegExp) => [...document.body.querySelectorAll("button")].find((one) => name.test(one.textContent ?? ""))
  return {
    client, sent, push, button,
    show: (next: FeedItem) => { show(next); draw() },
    press: (name: RegExp) => act(() => button(name)!.click()),
    box: () => document.body.querySelector("textarea")?.value,
    says: () => document.body.textContent,
    replies: () => sent.flatMap((m) => m.type === "feed.commit" ? m.replies : []),
  }
}

it.each(["card", "opened", "drafts"] as const)("offers and sends what he saved in Mail in place of Remy's words (%s)", async (at) => {
  const { show, press, says, box, replies } = mount(remys, at)
  show(his(5, "Please hold off"))
  if (at === "card") {
    expect(says()).toContain("Please hold off")
    expect(says()).not.toContain("Both changes are fine")
  } else expect(box()).toBe("Please hold off")
  press(/^Send/)
  await act(() => vi.dynamicImportSettled())
  expect(replies()).toEqual([{ item: "gmail:a", text: "Please hold off", saved: 5, route: { account: "work", thread: "t1", to: "dana@acme.test", version: 5 }, seen: [] }])
})

it.each(["card", "opened", "drafts"] as const)("won't send what he began here once he has saved another in Mail (%s)", async (at) => {
  const { client, show, button, press, replies, box } = mount(remys, at)
  act(() => client.setReplyDraft("gmail:a", "Fine, go ahead"))
  show(his(5, "Please hold off"))
  if (at === "card") {
    expect(button(/^Send/)).toBeUndefined()
    expect(button(/^Review$/)).toBeDefined()
    return
  }
  expect(button(/^Send/)!.disabled).toBe(true)
  press(/^Use Mail’s$/)
  expect(box()).toBe("Please hold off")
  press(/^Send/)
  await act(() => vi.dynamicImportSettled())
  expect(replies()).toEqual([{ item: "gmail:a", text: "Please hold off", saved: 5, route: { account: "work", thread: "t1", to: "dana@acme.test", version: 5 }, seen: [] }])
})

it("says so when he changed his reply from Mail here", async () => {
  const { client, press, replies } = mount(his(5, "Please hold off"), "opened")
  act(() => client.setReplyDraft("gmail:a", "Please hold off, Dana"))
  press(/^Send$/)
  await act(() => vi.dynamicImportSettled())
  expect(replies()).toEqual([{ item: "gmail:a", text: "Please hold off, Dana", saved: 5, edited: true, route: { account: "work", thread: "t1", to: "dana@acme.test", version: 5 }, seen: [] }])
})

it("never takes the words of one read of an email with the version of another", async () => {
  const { client, sent, show, push, press, replies, box } = mount(remys, "opened")
  act(() => { client.loadFeedDetail("gmail:a") })
  const { id } = sent.filter((m) => m.type === "feed.detail").at(-1)!
  show(his(5, "Please hold off"))
  push({ type: "feed.detail", id: id!, item: { ...remys, thread: [] } })
  expect(client.state.feed[0].saved_reply).toBeUndefined()
  expect(box()).toBe("Both changes are fine")
  press(/^Send$/)
  await act(() => vi.dynamicImportSettled())
  expect(replies()).toEqual([{ item: "gmail:a", text: "Both changes are fine", route: { account: "work", thread: "t1", to: "dana@acme.test", version: null }, seen: [] }])
})

it("sends the one he keeps, and asks again if he saves yet another", async () => {
  const { client, show, button, press, replies, box } = mount(his(5, "Please hold off"), "opened")
  act(() => client.setReplyDraft("gmail:a", "Please hold off, Dana"))
  expect(button(/^Send$/)!.disabled).toBe(false)
  show(his(6, "No"))
  press(/^Keep this one$/)
  expect(box()).toBe("Please hold off, Dana")
  show(his(7, "Not yet"))
  expect(button(/^Send$/)!.disabled).toBe(true)
  press(/^Keep this one$/)
  press(/^Send$/)
  await act(() => vi.dynamicImportSettled())
  expect(replies()).toEqual([{ item: "gmail:a", text: "Please hold off, Dana", over: 7, route: { account: "work", thread: "t1", to: "dana@acme.test", version: 7 }, seen: [] }])
})

it("points to a reply only Mail can show, and never asks Remy for another", () => {
  const { sent, show, press, says, box } = mount(his(5), "opened")
  show(his(5))
  expect(box()).toBe("")
  expect(says()).toContain("Your unsent reply is in Mail")
  const opened = vi.fn()
  window.addEventListener(MAIL_EVENT, opened)
  press(/^Open in Mail$/)
  window.removeEventListener(MAIL_EVENT, opened)
  expect(opened.mock.calls[0][0].detail).toEqual({ kind: "open", account: "work", thread: "t1" })
  clean()
  const card = mount(his(5), "card")
  expect(card.says()).toContain("Your unsent reply is in Mail")
  expect([...sent, ...card.sent].filter((m) => m.type === "feed.draft")).toEqual([])
})

it("shows his newer reply after the brain turns one down, with nothing sent", async () => {
  const { client, sent, push, press, box, says } = mount(his(5, "Please hold off"), "opened")
  press(/^Send$/)
  await act(() => vi.dynamicImportSettled())
  push({ type: "feed", id: sent.at(-1)!.id, items: [his(6, "No")], sent: [], failed: [{ item: "gmail:a", error: "Your reply changed in Mail. Check it, then send." }] })
  await act(async () => {})
  expect(box()).toBe("No")
  expect(says()).toContain("Your reply changed in Mail")
  expect(client.state.feed).toHaveLength(1)
})

const undrafted: FeedItem = { ...remys, draft: undefined }
const focus = () => act(() => document.body.querySelector("textarea")!.focus())

it.each(["opened", "drafts"] as const)("leaves the box alone when Remy's draft comes after he put the cursor in it (%s)", async (at) => {
  const { client, show, box, press, replies } = mount(undrafted, at)
  focus()
  show(remys)
  expect(box()).toBe("")
  act(() => client.setReplyDraft("gmail:a", "Not yet"))
  expect(box()).toBe("Not yet")
  press(/^Send/)
  await act(() => vi.dynamicImportSettled())
  expect(replies()).toEqual([{ item: "gmail:a", text: "Not yet", route: { account: "work", thread: "t1", to: "dana@acme.test", version: null }, seen: [] }])
})

it.each(["opened", "drafts"] as const)("shows Remy's draft in a box he hasn't touched (%s)", (at) => {
  const { show, box } = mount(undrafted, at)
  show(remys)
  expect(box()).toBe("Both changes are fine")
})

it("keeps a draft that came late one press away, also after he clears his own words", () => {
  const { client, sent, show, box, press, button } = mount(undrafted, "opened")
  focus()
  show(remys)
  press(/ Draft$/)
  expect(box()).toBe("Both changes are fine")
  expect(button(/ Draft$/)).toBeUndefined()
  act(() => client.setReplyDraft("gmail:a", ""))
  press(/ Draft$/)
  expect(box()).toBe("Both changes are fine")
  expect(sent.filter((m) => m.type === "feed.draft")).toEqual([])
})

it("lets him send once every draft is in, while Remy's answer is still on its way", () => {
  const { client, show, button } = mount(undrafted, "drafts")
  act(() => { void client.write({ type: "feed.draft", items: ["gmail:a"], explicit: true }, "bulk-draft", "feed") })
  expect(button(/^Send 1 reply$/)!.disabled).toBe(true)
  show(remys)
  expect(button(/^Send 1 reply$/)!.disabled).toBe(false)
})

it("waits in Review drafts for the drafts Home had already asked for", () => {
  const { client, show, box } = mount(undrafted, "drafts")
  act(() => { void client.write({ type: "feed.draft", items: ["gmail:a"] }, "auto-drafts", "feed") })
  expect(box()).toBeUndefined()
  show(remys)
  expect(box()).toBe("Both changes are fine")
})

it.each(["opened", "drafts"] as const)("doesn't bring back a reply he discarded while his cursor was in it (%s)", (at) => {
  const { show, box } = mount(his(5, "Sunday works."), at)
  focus()
  show(remys)
  expect(box()).toBe("")
})

it("shows Remy's draft on a card he opens again, whatever he did in the box before", () => {
  const { show, box } = mount(his(5, "Sunday works."), "opened")
  const reopen = (next: FeedItem) => {
    focus()
    act(() => openDetail(null))
    show(next)
    act(() => openDetail({ kind: "feed", id: remys.id }))
  }
  reopen(undrafted)
  expect(box()).toBe("")
  reopen(remys)
  expect(box()).toBe("Both changes are fine")
})

it("shows a draft that came late in Review drafts once he leaves the empty box", () => {
  const { show, box, button } = mount(undrafted, "drafts")
  focus()
  show(remys)
  expect(box()).toBe("")
  act(() => document.body.querySelector("textarea")!.blur())
  expect(box()).toBe("Both changes are fine")
  expect(button(/^Send 1 reply$/)!.disabled).toBe(false)
})

it("waits in Review drafts for a draft he asked for on its card", () => {
  const { client, show, box } = mount(undrafted, "drafts")
  act(() => { void client.write({ type: "feed.draft", items: ["gmail:a"], explicit: true }, "draft-gmail:a", "feed") })
  expect(box()).toBeUndefined()
  show(remys)
  expect(box()).toBe("Both changes are fine")
})

it("keeps a search-only reply open for Check in Gmail and a deliberate Send anyway", async () => {
  const row = { ...remys, at: Date.now() - 45 * 86_400_000, draft: undefined, mail_kind: "reply", can_reply: true as const, matters: true }
  const { client, sent, push, button, press, box, replies } = mount(row, "search")
  const find = () => {
    act(() => client.searchMail("Contract"))
    push({ type: "feed.found", id: sent.filter((m) => m.type === "feed.find").at(-1)!.id, items: [row] })
    act(() => { client.keepFound(client.state.mailSearch!.rows![0]); openDetail({ kind: "feed", id: row.id }) })
    push({ type: "feed.detail", id: sent.filter((m) => m.type === "feed.detail").at(-1)!.id, item: { ...row, thread: [], seen: ["a1"] } })
  }
  find()
  act(() => client.setReplyDraft(row.id, "I agree"))
  press(/^Send$/)
  await act(() => vi.dynamicImportSettled())
  expect(replies()).toEqual([{ item: row.id, text: "I agree", route: { account: "work", thread: "t1", to: "dana@acme.test", version: null }, seen: ["a1"] }])
  const commit = () => sent.filter((m) => m.type === "feed.commit").at(-1)!
  push({ type: "feed", id: commit().id, failed: [{ item: row.id, maybe_sent: true, error: "Check Gmail" }], sent: [] })
  await act(() => vi.dynamicImportSettled())
  expect(client.state.feed).toEqual([])
  expect(client.state.mail).toEqual([])
  expect(button(/^Check in Gmail/)).toBeDefined()
  expect(button(/^Send anyway$/)).toBeDefined()
  expect(button(/^Send$/)).toBeUndefined()
  push({ type: "feed", items: [], mail: [] })
  act(() => openDetail(null))
  find()
  expect(box()).toBe("I agree")
  expect(button(/^Check in Gmail/)).toBeDefined()
  await act(async () => { await client.sendReplies([{ item: row.id, text: "I agree" }], "stale") })
  expect(sent.filter((m) => m.type === "feed.prepare")).toHaveLength(1)
  press(/^Send anyway$/)
  await act(() => vi.dynamicImportSettled())
  expect(replies()).toEqual([replies()[0], { ...replies()[0], retry: true }])
  push({ type: "feed", id: commit().id, sent: [row.id] })
  await act(() => vi.dynamicImportSettled())
  expect(client.state.replyEdits[row.id]).toBeUndefined()
})
