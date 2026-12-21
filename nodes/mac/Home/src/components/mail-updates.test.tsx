// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import { SNAPSHOT_KEY } from "@/bridge/snapshot"
import type { Inbound, Outbound } from "@/bridge/types"
import { RemyProvider } from "@/state"
import { TooltipProvider } from "@/components/ui/tooltip"
import { NeedsYou } from "./needs-you"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate
vi.mock("@number-flow/react", () => ({ default: ({ value }: { value: number }) => <span>{value}</span> }))
const summary = "The west entrance closes Thursday for painting; use the east entrance."
const update: Inbound = { type: "feed", items: [], updates: [summary] }
const connected = { type: "apps", apps: [{ slug: "gmail", name: "Gmail", status: "connected" }] } satisfies Inbound
let unmount: () => void
afterEach(() => { unmount(); vi.useRealTimers(); localStorage.clear() })

function mount(full = false, resolving = false) {
  const sent: Outbound[] = []
  let receive: (message: Inbound) => void
  const client = new RemyClient({ send: (m) => sent.push(m), subscribe: (f) => { receive = f; return () => {} } })
  client.start()
  const push = (m: Inbound) => act(() => receive(m))
  const confirmGmail = () => {
    const request = sent.filter((m) => m.type === "apps.list").at(-1)!
    push({ ...connected, id: request.id })
    return request.id
  }
  const el = document.createElement("div")
  document.body.append(el)
  const root = createRoot(el)
  unmount = () => { act(() => root.unmount()); el.remove(); client.dispose() }
  if (!resolving) push({ type: "settings", settings: { account_key: "one", epoch: "first", apps: [], hotkey: "" } })
  push({ type: "connection", state: "online" })
  if (resolving) push({ type: "settings", settings: { account_key: "", epoch: "first", apps: [], hotkey: "" } })
  push(connected)
  act(() => root.render(<RemyProvider client={client}><TooltipProvider><NeedsYou full={full} cards={!full} /></TooltipProvider></RemyProvider>))
  return { client, push, el, sent, confirmGmail }
}

it.each([true, false])("renders one read-only update outside triage and drafts (Inbox: %s)", (full) => {
  const { client, push, el, sent } = mount(full)
  push(update)
  push(update)
  expect(el.querySelector('[aria-label="Updates"]')?.textContent).toContain(summary)
  expect(el.textContent?.split(summary)).toHaveLength(2)
  expect(el.querySelector('[aria-label="Updates"] :is(button, a, [role="button"]), [data-item]')).toBeNull()
  expect(client.state.feed).toEqual([])
  expect(sent.some((m) => m.type === "feed.draft" || m.type === "feed.send")).toBe(false)
})

it.each([
    { type: "feed", items: [] },
    { type: "feed", items: [], updates: [] },
    { type: "feed" },
    { type: "settings", settings: { account_key: "two", epoch: "first", apps: [], hotkey: "" } },
    { type: "settings", settings: { epoch: "next", apps: [], hotkey: "" } },
    { type: "connection", state: "offline" },
  ] satisfies Inbound[])("drops updates on a legacy or empty feed, disconnect or account change: $type", (next) => {
  const { push, el } = mount()
  push(update)
  expect(el.textContent).toContain(summary)
  push(next)
  expect(el.textContent).not.toContain(summary)
})

it.each([true, false])("holds Gmail updates through a per-account Gmail removal (another account remains: %s)", (remains) => {
  const { client, push, el, sent } = mount()
  const personal = { key: "a".repeat(64), account: "Personal", status: "connected" as const }
  const work = { key: "b".repeat(64), account: "Work", status: "connected" as const }
  const gmail = (accounts: typeof work[]) => ({ slug: "gmail", name: "Gmail", status: "connected" as const, accounts })
  const latest = () => sent.filter((m) => m.type === "apps.list").at(-1)!.id
  const before = latest()
  push({ type: "apps", id: before, apps: [gmail([personal, work])] })
  push({ type: "feed", updates: [summary], updates_for: before })
  expect(el.textContent).toContain(summary)
  act(() => client.removeAccount("gmail", work.key))
  const removal = sent.find((m) => m.type === "apps.remove")!
  expect(el.textContent).not.toContain(summary)
  push({ type: "feed", updates: [summary], updates_for: before })
  expect(el.textContent).not.toContain(summary)
  push({ type: "apps", id: removal.id, apps: remains ? [gmail([personal])] : [], removed: { slug: "gmail", key: work.key } })
  expect(el.textContent).not.toContain(summary)
  const after = latest()
  expect(after).not.toBe(before)
  push({ type: "apps", id: after, apps: remains ? [gmail([personal])] : [] })
  push({ type: "feed", updates: [summary], updates_for: after })
  expect(el.textContent?.includes(summary)).toBe(remains)
})

it("lifts the unlink fence when the disconnect reply loses to a newer apps list", () => {
  const { client, push, el, sent, confirmGmail } = mount()
  let id = ""
  act(() => { id = client.send({ type: "apps.disconnect", slug: "gmail" }, "settings") })
  act(() => client.loadApps())
  push({ ...connected, id: sent.filter((m) => m.type === "apps.list").at(-1)!.id })
  push({ ...connected, id })
  const inventory = confirmGmail()
  push({ ...update, updates_for: inventory })
  expect(el.textContent).toContain(summary)
})

it("does not hold the next Home's updates behind the previous Home's pending unlink", () => {
  const { client, push, el, confirmGmail } = mount()
  let id = ""
  act(() => { id = client.send({ type: "apps.disconnect", slug: "gmail" }, "settings") })
  push({ type: "settings", settings: { account_key: "two", epoch: "first", apps: [], hotkey: "" } })
  push({ type: "apps", id, apps: [] })
  const inventory = confirmGmail()
  push({ ...update, updates_for: inventory })
  expect(el.textContent).toContain(summary)
})

it("rechecks Gmail on a later push once another app's disconnect has failed", () => {
  const { client, push, el, sent, confirmGmail } = mount()
  let id = ""
  act(() => { id = client.send({ type: "apps.disconnect", slug: "outlook" }, "settings") })
  push({ type: "error", id, error: "Couldn't disconnect Outlook." })
  push({ type: "apps", apps: [] })
  push({ type: "error", id: sent.filter((m) => m.type === "apps.list").at(-1)!.id, error: "unavailable" })
  push(connected)
  const inventory = confirmGmail()
  push({ ...update, updates_for: inventory })
  expect(el.textContent).toContain(summary)
})

it("rechecks a remaining Gmail account when a finished removal resets updates before this window's list", () => {
  const { client, push, el, sent, confirmGmail } = mount()
  push({ ...update, updates_for: confirmGmail() })
  expect(el.textContent).toContain(summary)
  act(() => client.loadApps())
  const list = sent.filter((m) => m.type === "apps.list").at(-1)!.id
  push({ type: "feed", updates_reset: true })
  expect(el.textContent).not.toContain(summary)
  push({ type: "apps", id: list, apps: [{ slug: "gmail", name: "Gmail", status: "connected", accounts: [{ key: "two", status: "connected" }] }], removals: [{ slug: "gmail", key: "one" }] })
  const inventory = confirmGmail()
  expect(inventory).not.toBe(list)
  push({ ...update, updates_for: inventory })
  expect(el.textContent).toContain(summary)
})

it.each([true, false])("keeps Gmail updates cleared across unlink (late feed first: %s)", (first) => {
  const { client, push, el, sent, confirmGmail } = mount()
  const old = sent.find((m) => m.type === "feed.get")!
  push(update)
  expect(el.textContent).toContain(summary)
  let id = ""
  act(() => { id = client.send({ type: "apps.disconnect", slug: "gmail" }, "settings") })
  expect(el.textContent).not.toContain(summary)
  push(connected)
  if (first) push({ type: "feed", updates: [summary] })
  expect(el.textContent).not.toContain(summary)
  push({ type: "apps", id, apps: [] })
  if (!first) push(update)
  expect(el.textContent).not.toContain(summary)
  push(connected)
  push({ ...update, id: old.id })
  push(update)
  expect(el.textContent).not.toContain(summary)
  const inventory = confirmGmail()
  push(update)
  expect(el.textContent).not.toContain(summary)
  push({ ...update, updates_for: inventory })
  expect(el.textContent).toContain(summary)
  push({ type: "apps", apps: [{ slug: "gmail", name: "Gmail", status: "needs_auth" }] })
  expect(el.textContent).not.toContain(summary)
  push(update)
  expect(el.textContent).not.toContain(summary)
})

it("replaces just the read-only summaries without refreshing pending actions", () => {
  const { client, push, el } = mount(true)
  push({ type: "feed", items: [{ id: "test", title: "Existing review", app: "github", kind: "review", at: Date.now() }] })
  const actions = client.state.feed
  push({ type: "feed", updates: [summary] })
  expect(el.textContent).toContain(summary)
  expect(client.state.feed).toBe(actions)
  push({ type: "feed", updates: [] })
  expect(el.textContent).not.toContain(summary)
  expect(client.state.feed).toBe(actions)
})

it("retires only the classified Gmail reply when the FYI arrives", async () => {
  const { client, push, el } = mount(true)
  const item = { title: "Entrance", id: "gmail:closure", kind: "reply", app: "gmail", at: Date.now(), reply_expected: null } as const
  push({ type: "feed", items: [item, { ...item, title: "Other question", id: "gmail:meeting" }] })
  expect(el.textContent).toContain("Entrance")
  push({ type: "feed", updates: [summary], no_reply: [item.id] })
  expect(el.textContent).toContain(summary)
  await vi.waitFor(async () => {
    await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())))
    expect(el.querySelectorAll("[data-item]")).toHaveLength(1)
  }, { interval: 10, timeout: 3000 })
  expect(el.textContent).not.toContain("Entrance")
  expect(client.state.feed.map((m) => m.id)).toEqual(["gmail:meeting"])
})

it("accepts a current write's updates but never replaces newer updates with a stale response", async () => {
  const { client, push, sent, el, confirmGmail } = mount(true)
  const action = { type: "feed.act", item: "github:review", action: "snooze" } as const
  push(update)
  let done!: Promise<unknown>
  act(() => { done = client.write(action, "review", "feed") })
  const first = sent.filter((m) => m.type === "feed.act").at(-1)!
  push({ ...update, id: first.id })
  await done
  expect(el.textContent).toContain(summary)
  act(() => { done = client.write(action, "review", "feed") })
  const late = sent.filter((m) => m.type === "feed.act").at(-1)!
  push({ type: "apps", apps: [] })
  push(connected)
  const inventory = confirmGmail()
  push({ type: "feed", updates: ["Current account only"], updates_for: inventory })
  push({ ...update, id: late.id })
  await done
  expect(el.textContent).toContain("Current account only")
  expect(el.textContent).not.toContain(summary)
})

it("allows fresh updates after a timed-out unlink only once Gmail is confirmed connected", () => {
  vi.useFakeTimers()
  const { client, push, el, confirmGmail } = mount()
  act(() => client.send({ type: "apps.disconnect", slug: "gmail" }, "settings"))
  act(() => vi.advanceTimersByTime(16000))
  push(update)
  expect(el.textContent).not.toContain(summary)
  push({ type: "connection", state: "offline" })
  push({ type: "connection", state: "online" })
  const inventory = confirmGmail()
  push({ ...update, updates_for: inventory })
  expect(el.textContent).toContain(summary)
})

it("does not treat a send receipt without feed items as an empty summary replacement", async () => {
  const { client, push, sent, el } = mount()
  push(update)
  let done!: Promise<unknown>
  act(() => { done = client.write({ type: "feed.send", replies: [{ item: "gmail:other", text: "Synthetic" }] }, "send", "feed") })
  const request = sent.filter((m) => m.type === "feed.send").at(-1)!
  push({ type: "feed", id: request.id, sent: ["gmail:other"] })
  expect(await done).toMatchObject({ sent: ["gmail:other"] })
  expect(el.textContent).toContain(summary)
})

it.each([false, true])("recovers when an online Mac resolves its account key (inventory first: %s)", (first) => {
  const { push, sent, el, confirmGmail } = mount(false, true)
  const latest = (type: "apps.list" | "feed.get") => sent.filter((m) => m.type === type).at(-1)!.id
  const inventory = latest("apps.list")
  const feed = latest("feed.get")
  if (first) confirmGmail()
  push({ type: "settings", settings: { account_key: "one", epoch: "first", apps: [], hotkey: "" } })
  if (!first) push({ ...connected, id: inventory })
  push({ ...update, id: feed })
  expect(el.textContent).not.toContain(summary)
  expect(latest("apps.list")).not.toBe(inventory)
  const current = confirmGmail()
  expect(latest("feed.get")).not.toBe(feed)
  push({ ...update, id: latest("feed.get") })
  expect(el.textContent).toContain(summary)
  push({ type: "feed", updates: ["Classified update"], updates_for: current })
  expect(el.textContent).toContain("Classified update")
  expect(sent.filter((m) => m.type === "apps.list")).toHaveLength(2)
})

it("replaces an in-flight parallel feed when recovery gets a confirmed inventory", () => {
  const { push, sent, confirmGmail, el } = mount()
  push({ type: "feed", updates_reset: true })
  push({ type: "connection", state: "offline" })
  push({ type: "connection", state: "online" })
  const feed = () => sent.filter((m) => m.type === "feed.get").at(-1)!.id
  const parallel = feed()
  confirmGmail()
  expect(feed()).not.toBe(parallel)
  push({ ...update, id: feed() })
  push({ type: "feed", id: parallel, items: [] })
  expect(el.textContent).toContain(summary)
})

it("a pre-unlink feed does not suppress recovery or erase the confirmed summary", () => {
  const { client, push, sent, el, confirmGmail } = mount()
  const get = () => sent.filter((m) => m.type === "feed.get").at(-1)!.id
  const old = get()
  let id = ""
  act(() => { id = client.send({ type: "apps.disconnect", slug: "gmail" }, "settings") })
  push({ type: "error", id, error: "Not disconnected" })
  const inventory = confirmGmail()
  expect(get()).not.toBe(old)
  push({ ...update, id: get() })
  push({ type: "feed", id: old, items: [] })
  expect(el.textContent).toContain(summary)
  act(() => client.refreshFeed())
  push({ type: "feed", updates: ["Replacement FYI"], updates_for: inventory })
  push({ type: "feed", id: get(), items: [], updates_discarded: true })
  expect(el.textContent).toContain("Replacement FYI")
  push({ type: "feed", items: [], updates: [], updates_for: inventory })
  expect(el.textContent).not.toContain("Replacement FYI")
})

it("an older empty inventory and a renamed Home cannot clear another account's current FYI", () => {
  const { client, push, sent, el, confirmGmail } = mount()
  const old = sent.find((m) => m.type === "apps.list")!
  push({ type: "snapshot.clear" })
  push({ type: "connection", state: "offline" })
  const settings = { epoch: "second", account_key: "two", apps: [], hotkey: "", account: { home: "Demo", name: "Test", mac: "Mac" } }
  push({ type: "settings", settings })
  push({ type: "connection", state: "online" })
  const current = confirmGmail()
  push({ ...update, updates_for: current })
  push({ type: "apps", id: old.id, apps: [] })
  expect(client.state.updates).toEqual([summary])
  push({ type: "settings", settings: { ...settings, account: { ...settings.account, home: "Renamed" } } })
  expect(el.textContent).toContain(summary)
})

it.each(["timeout", "error"] as const)("rechecks Gmail if inventory raced unlink %s, regardless of feed order", (end) => {
  vi.useFakeTimers()
  const { client, push, sent, el, confirmGmail } = mount()
  let id = ""
  act(() => { id = client.send({ type: "apps.disconnect", slug: "gmail" }, "settings") })
  push({ type: "connection", state: "offline" })
  push({ type: "connection", state: "online" })
  const early = confirmGmail()
  const feedId = () => sent.filter((m) => m.type === "feed.get").at(-1)!.id
  const held = feedId()
  push({ ...update, id: held })
  expect(el.textContent).not.toContain(summary)
  if (end === "timeout") act(() => vi.advanceTimersByTime(16000))
  else push({ type: "error", id, error: "Failed to unlink" })
  const current = confirmGmail()
  expect(current).not.toBe(early)
  expect(feedId()).not.toBe(held)
  push({ ...update, id: feedId() })
  expect(el.textContent).toContain(summary)
})

it("rejects late updates during sign-out and after the account changes", () => {
  const { push, el, client } = mount()
  push(update)
  act(() => client.send({ type: "account.sign_out" }))
  expect(el.textContent).not.toContain(summary)
  push(update)
  expect(el.textContent).not.toContain(summary)
  push({ type: "settings", settings: { account_key: "two", epoch: "second", apps: [], hotkey: "" } })
  push(update)
  expect(el.textContent).not.toContain(summary)
})

it("ignores obsolete pushes on a second window even after Gmail reconnects", () => {
  const { push, el, confirmGmail } = mount()
  const original = confirmGmail()
  push({ ...update, updates_for: original })
  expect(el.textContent).toContain(summary)
  push({ type: "feed", updates_reset: true })
  push(connected)
  push({ ...update, updates_for: original })
  expect(el.textContent).not.toContain(summary)
  const current = confirmGmail()
  expect(current).not.toBe(original)
  push({ type: "feed", updates: ["Current account only"], updates_for: current })
  push({ type: "feed", updates: [summary], updates_for: original })
  expect(el.textContent).toContain("Current account only")
  expect(el.textContent).not.toContain(summary)
})

it("never snapshots the live summary and clears it when Home is forgotten", () => {
  vi.useFakeTimers()
  const { push, client, el } = mount()
  push(update)
  act(() => vi.advanceTimersByTime(600))
  const stored = localStorage.getItem(SNAPSHOT_KEY)!
  expect(JSON.parse(stored).feed.items).toEqual([])
  expect(stored).not.toContain(summary)
  expect(el.textContent).toContain(summary)
  push({ type: "snapshot.clear" })
  push(update)
  expect(client.state.updates).toEqual([])
  expect(el.textContent).not.toContain(summary)
})
