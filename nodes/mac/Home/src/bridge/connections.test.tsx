// @vitest-environment happy-dom
import { act, type ReactNode } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { RemyProvider } from "@/state"
import { Shell } from "@/shell"
import { toast } from "sonner"
import { TooltipProvider } from "@/components/ui/tooltip"
import { AppBrowser } from "@/components/app-browser"
import { NeedsYou } from "@/components/needs-you"
import { StatusLine } from "@/components/status-line"
import { HomeStream } from "@/views/home-stream"
import { RemyClient } from "./client"
import type { Inbound, Outbound } from "./types"

vi.mock("@/views/settings", () => ({ SettingsView: () => null }))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate

const gmail = { slug: "gmail", name: "Gmail", status: "connected" }
const calendar = { slug: "googlecalendar", name: "Google Calendar", status: "connected" }
const personal = { key: "a".repeat(64), account: "Personal", status: "connected" }
const work = { key: "b".repeat(64), account: "Work", status: "connected" }
const both = { ...gmail, accounts: [personal, work] }
const roots: (() => void)[] = []

function harness(node?: ReactNode) {
  const sent: Outbound[] = []
  let receive: (m: Inbound) => void = () => {}
  const client = new RemyClient({ subscribe(l) { receive = l; return () => {} }, send: m => sent.push(m) })
  const push = (m: object) => act(() => receive(m as Inbound))
  const last = (type: string) => sent.filter(m => m.type === type).at(-1)!
  const root = createRoot(document.body.appendChild(document.createElement("div")))
  client.start()
  push({ type: "connection", state: "online" })
  if (node) act(() => root.render(<RemyProvider client={client}><TooltipProvider>{node}</TooltipProvider></RemyProvider>))
  roots.push(() => { act(() => root.unmount()); client.dispose() })
  return { client, sent, push, last, list: (apps: object[]) => push({ type: "apps", id: last("apps.list").id, apps }) }
}

beforeEach(() => { vi.useFakeTimers(); localStorage.clear() })
afterEach(() => { roots.splice(0).forEach(remove => remove()); document.body.replaceChildren(); vi.useRealTimers() })

describe("from sign-in to first read", () => {
  it("doesn't leave a browser instruction over a completed connection", () => {
    const { client, push, list } = harness(<Shell native={false} />)
    list([])
    act(() => { client.send({ type: "apps.connect", id: "sign-in", slug: calendar.slug }) })
    push({ type: "apps.connect", id: "sign-in", url: "https://example.test/connect" })
    expect(document.body.textContent).toMatch(/browser/i)
    push({ type: "apps", apps: [calendar] })
    expect(document.body.textContent).not.toMatch(/in your browser/i)
    expect(toast.getToasts()).not.toContainEqual(expect.objectContaining({ title: expect.stringMatching(/in your browser/i) }))
  })

  it.each(["apps.connect", "open"])("keeps the %s error on the app and exits sign-in", stage => {
    const { client, last, push, list } = harness()
    list([])
    const id = client.send({ type: "apps.connect", slug: "gmail" })
    if (stage === "open") push({ type: "apps.connect", id, url: "https://example.test/gmail" })
    push({ type: "error", id: last(stage).id, error: "Couldn't open Gmail." })
    expect(client.state.errors["connect-gmail"]).toBe("Couldn't open Gmail.")
    expect(client.state.errors.global).toBeUndefined()
    expect(client.state.connectingApps.gmail).toBeUndefined()
  })

  it("accepts new reads when a temporarily unavailable mailbox returns", () => {
    const { client, push, list } = harness()
    const outlook = { slug: "outlook", name: "Outlook", status: "connected", accounts: [work] }
    list([outlook])
    push({ type: "feed", items: [{ app: "outlook", id: "draft", connection_key: work.key }] })
    client.setReplyDraft("draft", "Unsent")
    client.loadApps()
    list([])
    expect(client.state.replyEdits.draft).toBe("Unsent")
    client.loadApps()
    list([outlook])
    push({ type: "feed", items: [{ app: "outlook", id: "returned", connection_key: work.key }] })
    expect(client.state.feed.map(item => item.id)).toEqual(["returned"])
  })

  it("offers a read-only retry when a managed Outlook grant drops out of the feed read", () => {
    const { client, sent, push, list, last } = harness(<NeedsYou cards />)
    push({ type: "features", types: ["mail.outlook.v1"] })
    list([{ slug: "outlook", name: "Outlook", status: "connected", accounts: [work] }])
    const checked_at = Date.now() - 60_000
    const complete = { type: "feed", items: [], checks: [{ slug: "outlook", key: work.key, checked_at, status: "ok" }] }
    push({ ...complete, id: last("feed.get").id })
    act(() => client.refreshFeed())
    push({ type: "feed", id: last("feed.get").id, items: [] })
    expect(document.body.textContent).toMatch(/Outlook.*Not checked.*Last checked/)
    act(() => [...document.querySelectorAll("button")].find(b => b.textContent === "Retry")!.click())
    expect(last("feed.get")).toMatchObject({ retry: true })
    expect(sent.some(message => message.type === "apps.connect")).toBe(false)
    push({ ...complete, id: last("feed.get").id })
    expect(document.body.textContent).not.toContain("Not checked")
  })

  it("asks which sign-ins still work when a mailbox it was reading drops out", () => {
    const { client, sent, push, list, last } = harness()
    list([{ ...gmail, accounts: [work] }])
    const asked = () => sent.filter(m => m.type === "apps.list").length
    const before = asked()
    push({ type: "feed", id: last("feed.get").id, items: [], checks: [{ slug: "gmail", key: work.key, checked_at: Date.now(), status: "ok" }] })
    expect(asked()).toBe(before)
    act(() => client.refreshFeed())
    push({ type: "feed", id: last("feed.get").id, items: [] })
    expect(asked()).toBe(before + 1)
  })

  it("does not ask a calendar-only Outlook connection to retry mail", () => {
    const { push, list, last } = harness(<NeedsYou cards />)
    list([{ slug: "outlook", name: "Outlook", status: "connected", accounts: [work] }])
    push({ type: "feed", id: last("feed.get").id, items: [] })
    expect(document.body.textContent).not.toContain("Retry")
  })

  it("doesn't consume a pending sign-in with an existing sibling's inventory", () => {
    const { client, push, list, sent } = harness()
    const id = client.send({ type: "apps.connect", slug: "gmail" })
    list([{ ...gmail, accounts: [personal] }])
    expect(client.state.connectingApps.gmail.phase).toBe("opening")
    push({ type: "apps.connect", id, url: "https://example.test/connect", connection_key: work.key })
    expect(sent.filter(m => m.type === "open")).toHaveLength(1)
    push({ type: "apps", apps: [{ ...gmail, accounts: [personal] }] })
    expect(client.state.connectingApps.gmail.phase).toBe("browser")
  })

  it("doesn't label the catalog connected for a different account mid-sign-in", () => {
    const { client, push, list, last } = harness(<AppBrowser open onOpenChange={() => {}} />)
    list([])
    act(() => client.browse("", ""))
    push({ type: "apps.catalog", id: last("apps.catalog").id, apps: [{ ...gmail, status: undefined, auth: "managed" }], total: 1 })
    act(() => { client.send({ type: "apps.connect", slug: "gmail" }) })
    push({ type: "apps", apps: [{ ...gmail, accounts: [personal] }] })
    expect(document.body.textContent).not.toContain("Connected")
    push({ type: "apps.connect", id: last("apps.connect").id, url: "https://example.test/connect", connection_key: work.key })
    expect(document.body.textContent).not.toContain("Connected")
    push({ type: "apps", apps: [both] })
    expect(document.body.textContent).toContain("Connected")
  })

  it.each([
    [{ slug: "gmail", result: "repeat", account: "sam@example.test" }, "sam@example.test is already connected. Nothing changed."],
    [{ slug: "gmail", result: "failed" }, "Couldn’t sign in to Gmail. Nothing changed."],
  ])("adds another account while the first stays Connected, and says when nothing was added: $result", (signin, said) => {
    const { client, push, list, last } = harness(<AppBrowser open onOpenChange={() => {}} />)
    push({ type: "features", types: ["core.v1"] })
    list([{ ...gmail, accounts: [personal] }])
    act(() => client.browse("", ""))
    push({ type: "apps.catalog", id: last("apps.catalog").id, apps: [{ ...gmail, status: undefined, auth: "managed" }], total: 1 })
    const add = () => [...document.querySelectorAll("button")].find(button => button.textContent === "Add another account")!
    act(() => { add().click() })
    expect(last("apps.connect")).toMatchObject({ slug: "gmail", add: true })
    push({ type: "apps.connect", id: last("apps.connect").id, url: "https://example.test/connect", connection_key: work.key })
    expect(document.body.textContent).toContain("Connected")
    expect(add().disabled).toBe(true)
    push({ type: "apps", apps: [{ ...gmail, accounts: [personal] }], signin })
    expect(client.state.connectingApps.gmail).toBeUndefined()
    expect(add().disabled).toBe(false)
    expect(toast.getToasts()).toContainEqual(expect.objectContaining({ title: said }))
  })

  it("stops waiting for an app whose sign-in he refused, and says so by its name", () => {
    const { client, push, list, last } = harness(<AppBrowser open onOpenChange={() => {}} />)
    push({ type: "features", types: ["core.v1"] })
    list([])
    act(() => client.browse("", ""))
    push({ type: "apps.catalog", id: last("apps.catalog").id, apps: [{ slug: "notion", name: "Notion", auth: "managed" }], total: 1 })
    act(() => client.connectApp("notion"))
    push({ type: "apps.connect", id: last("apps.connect").id, url: "https://example.test/connect", connection_key: work.key })
    expect(client.state.connectingApps.notion.phase).toBe("browser")
    push({ type: "apps", apps: [], signin: { slug: "notion", result: "failed", key: work.key } })
    expect(client.state.connectingApps.notion).toBeUndefined()
    expect(toast.getToasts()).toContainEqual(expect.objectContaining({ title: "Couldn’t sign in to Notion. Nothing changed." }))
  })

  it("keeps a sign-in of its own going when another one ends", () => {
    const { client, push, list, last } = harness()
    push({ type: "features", types: ["core.v1"] })
    list([{ ...gmail, accounts: [personal] }])
    act(() => client.connectApp("gmail", true))
    push({ type: "apps", apps: [{ ...gmail, accounts: [personal] }], signin: { slug: "gmail", result: "failed", key: "another" } })
    expect(client.state.connectingApps.gmail?.phase).toBe("opening")
    push({ type: "apps.connect", id: last("apps.connect").id, url: "https://example.test/connect", connection_key: work.key })
    push({ type: "apps", apps: [{ ...gmail, accounts: [personal] }], signin: { slug: "gmail", result: "failed", key: "another" } })
    expect(client.state.connectingApps.gmail?.phase).toBe("browser")
    push({ type: "apps", apps: [{ ...gmail, accounts: [personal] }], signin: { slug: "gmail", result: "failed", key: work.key } })
    expect(client.state.connectingApps.gmail).toBeUndefined()
  })

  it("offers no other account in today's app, and says nothing when a sign-in there fails", () => {
    const { client, push, list, last } = harness(<AppBrowser open onOpenChange={() => {}} />)
    const said = toast.getToasts().length
    list([{ ...gmail, accounts: [personal] }])
    act(() => client.browse("", ""))
    push({ type: "apps.catalog", id: last("apps.catalog").id, apps: [{ ...gmail, status: undefined, auth: "managed" }], total: 1 })
    expect(document.body.textContent).toContain("Connected")
    expect([...document.querySelectorAll("button")].map(button => button.textContent)).not.toContain("Add another account")
    push({ type: "apps", apps: [{ ...gmail, accounts: [personal] }], signin: { slug: "gmail", result: "failed" } })
    expect(toast.getToasts()).toHaveLength(said)
  })

  it.each([gmail, calendar])("refreshes $slug without scan.connect and ignores the old page", app => {
    const { client, sent, push, last, list } = harness()
    list([])
    const previous = last("calendar.get")
    const id = client.send({ type: "apps.connect", slug: app.slug })
    push({ type: "apps.connect", id, url: "https://example.test/connect" })
    push({ type: "ok", id: last("open").id })
    const start = sent.length
    push({ type: "apps", apps: [app] })
    expect(sent.slice(start).map(m => m.type)).toEqual(expect.arrayContaining(["calendar.get", "feed.get", "suggestions.get"]))
    expect(last("calendar.get")).toMatchObject({ ...previous, id: expect.not.stringMatching(`^${previous.id}$`) })
    push({ ...last("calendar.get"), type: "calendar", part: "brain", calendars: [], events: [{ id: "today" }] })
    push({ ...previous, type: "calendar", part: "brain", calendars: [], events: [] })
    expect(client.state.calendar?.events.map(e => e.id)).toEqual(["today"])
  })

  it("rechecks a pending browser return a bounded number of times, never retries consent or accepts a sibling", () => {
    const { client, sent, push, last, list } = harness()
    list([{ ...gmail, accounts: [personal] }])
    const id = client.send({ type: "apps.connect", slug: "gmail" })
    push({ type: "apps.connect", id, url: "https://example.test/connect", connection_key: work.key })
    push({ type: "ok", id: last("open").id })
    act(() => vi.advanceTimersByTime(5_000))
    expect(sent.filter(m => m.type === "apps.list").length).toBeGreaterThan(1)
    list([{ ...gmail, accounts: [personal] }])
    act(() => vi.advanceTimersByTime(200_000))
    expect(client.state.connectingApps.gmail.phase).toBe("unverified")
    expect(sent.filter(m => m.type === "apps.list").length).toBeLessThan(12)
    expect(sent.filter(m => m.type === "apps.connect")).toHaveLength(1)
    client.loadApps()
    list([both])
    expect(client.state.connectingApps.gmail.phase).toBe("reading")
    push({ type: "feed", items: [], checks: [{ slug: "gmail", key: personal.key, checked_at: Date.now(), status: "ok" }] })
    expect(client.state.connectingApps.gmail.phase).toBe("reading")
    push({ type: "feed", items: [], checks: [{ slug: "gmail", key: work.key, checked_at: Date.now(), status: "ok" }] })
    expect(client.state.connectingApps.gmail).toBeUndefined()
  })

  it("says a slow sign-in page is still coming, and that the browser opens when it's ready", () => {
    const { client, list } = harness(<Shell native={false} />)
    list([])
    act(() => { client.send({ type: "apps.connect", slug: "gmail" }) })
    expect(document.body.textContent).toContain("Opening sign-in…")
    act(() => vi.advanceTimersByTime(20_000))
    expect(document.body.textContent).toContain("Still opening sign-in. Your browser opens when it's ready.")
  })

  it("reconnects from the offline notice and the sidebar", () => {
    const { sent, push } = harness(<Shell native={false} />)
    push({ type: "agenda", items: [] })
    push({ type: "settings", settings: { hotkey: "", apps: [] } })
    push({ type: "connection", state: "connecting", retry_at: Date.now() + 30_000 })
    const press = (name: string) => act(() => [...document.querySelectorAll("button")].find(b => (b.getAttribute("aria-label") ?? b.textContent) === name)!.click())
    press("Try again")
    press("Retry now")
    expect(sent.filter(m => m.type === "reconnect")).toHaveLength(2)
    expect(sent.filter(m => m.type === "hello")).toHaveLength(1)
    expect(document.body.textContent).toContain("Retrying now…")
  })

  it("keeps the open catalog in sync even when the catalog page is older", () => {
    const { client, last, push, list } = harness(<AppBrowser open onOpenChange={() => {}} />)
    list([])
    act(() => client.browse("", ""))
    push({ type: "apps.catalog", id: last("apps.catalog").id, apps: [{ ...gmail, status: undefined, auth: "managed" }], total: 1 })
    expect([...document.querySelectorAll("button")].some(b => b.textContent === "Connect")).toBe(true)
    push({ type: "apps", apps: [gmail] })
    expect(document.body.textContent).toContain("Connected")
    expect([...document.querySelectorAll("button")].some(b => b.textContent === "Connect")).toBe(false)
  })

  it("doesn't call an empty partial or failed read healthy, and retries without reauthorizing", () => {
    const { sent, push, last, list } = harness(<><NeedsYou cards /><StatusLine onApps={() => {}} /></>)
    list([both])
    const checked_at = Date.now() - 60_000
    push({ type: "feed", id: last("feed.get").id, items: [], partial: ["gmail"], checks: [
      { slug: "gmail", key: personal.key, checked_at, status: "ok" },
      { slug: "gmail", key: work.key, checked_at, status: "partial", last_success: checked_at - 3600_000 },
    ] })
    expect(document.body.textContent).not.toMatch(/Nothing needs you|healthy/)
    expect(document.body.textContent).toMatch(/Gmail.*Work.*Last checked/i)
    const retry = [...document.querySelectorAll("button")].find(b => b.textContent === "Retry")!
    act(() => retry.click())
    expect(sent.filter(m => m.type === "feed.get")).toHaveLength(2)
    push({ type: "error", id: last("feed.get").id, error: "Couldn't check Gmail." })
    expect(document.body.textContent).not.toMatch(/Nothing needs you|healthy/)
    expect(document.body.textContent).toContain("Retry")
    expect(sent.some(m => m.type === "apps.connect")).toBe(false)
  })

  it("calls an app checked when its one account is covered by a check that names no account", () => {
    const { client, push, last, list } = harness(<StatusLine onApps={() => {}} />)
    const slack = { slug: "slack", name: "Slack", status: "connected", accounts: [work] }
    const feed = { type: "feed", items: [], checks: [{ slug: "slack", checked_at: Date.now(), status: "ok" }] }
    list([slack])
    push({ ...feed, id: last("feed.get").id })
    expect(document.body.textContent).toContain("1 account healthy")
    for (const accounts of [[personal], [personal, work]]) {
      act(() => client.loadApps())
      list([{ ...slack, accounts }])
      expect(client.state.apps[0].accounts).toHaveLength(accounts.length)
      expect(client.state.stale.apps).toBeUndefined()
      expect(document.body.textContent).not.toContain("healthy")
      push({ ...feed, id: last("feed.get").id })
      expect(document.body.textContent!.includes("healthy")).toBe(accounts.length === 1)
    }
  })

  it("keeps the failure through a pending retry and only clears it on a fresh check", () => {
    const { client, last, push, list } = harness(<NeedsYou cards />)
    list([{ ...gmail, accounts: [work] }])
    const frame = { type: "feed", items: [], checks: [{ slug: "gmail", key: work.key, checked_at: Date.now(), status: "ok" }] }
    push({ ...frame, id: last("feed.get").id })
    expect(document.body.textContent).toContain("Nothing needs you")
    act(() => client.refreshFeed())
    push({ type: "error", id: last("feed.get").id, error: "Couldn't check Gmail." })
    expect(document.body.textContent).not.toContain("Nothing needs you")
    act(() => [...document.querySelectorAll("button")].find(b => b.textContent === "Retry")!.click())
    expect(document.body.textContent).not.toContain("Nothing needs you")
    expect(last("feed.get")).toMatchObject({ retry: true })
    push({ ...frame, id: last("feed.get").id })
    expect(document.body.textContent).toContain("Nothing needs you")
  })

  it("drops a removed calendar's events but not a sibling calendar or the local half", () => {
    const { client, last, push, list } = harness()
    list([{ ...calendar, accounts: [personal, work] }])
    const range = last("calendar.get")
    const entries = [personal, work].map(({ key, account }) => ({ id: account, source: "googlecalendar", connection_key: key }))
    push({ type: "calendar", part: "mac", ...("from" in range && { from: range.from, to: range.to }), calendars: [{ id: "local", source: "mac" }], events: [{ id: "local", calendar: "local" }] })
    push({ ...range, type: "calendar", part: "brain", calendars: entries, events: entries.map(({ id }) => ({ id, calendar: id })) })
    push({ type: "apps", apps: [{ ...calendar, accounts: [personal] }], removed: { slug: "googlecalendar", key: work.key } })
    expect(client.state.calendar?.events.map(e => e.id).sort()).toEqual(["Personal", "local"])
  })

  it("never opens a superseded link after the home changes", () => {
    const { client, sent, push } = harness()
    push({ type: "settings", settings: { epoch: "one", account_key: "first", apps: [] } })
    const id = client.send({ type: "apps.connect", slug: "gmail" })
    push({ type: "settings", settings: { epoch: "two", account_key: "other", apps: [] } })
    push({ type: "apps.connect", id, url: "https://example.test/late" })
    expect(sent.some(m => m.type === "open")).toBe(false)
    expect(client.state.connectingApps).toEqual({})
  })

  it("reports a newly connected but unselected Calendar instead of waiting for the sibling read forever", () => {
    const { client, push, last, list } = harness(<NeedsYou cards />)
    list([{ ...calendar, accounts: [personal] }])
    let id = ""
    act(() => { id = client.send({ type: "apps.connect", slug: calendar.slug }) })
    push({ type: "apps.connect", id, url: "https://example.test/connect", connection_key: work.key })
    push({ type: "apps", apps: [{ ...calendar, accounts: [personal, work] }] })
    push({ ...last("calendar.get"), type: "calendar", part: "brain", calendars: [], events: [], checks: [
      { slug: "googlecalendar", key: personal.key, checked_at: Date.now(), status: "ok" },
    ] })
    expect(document.body.textContent).toMatch(/Google Calendar · Work.*Not checked/)
    expect(client.state.connectingApps.googlecalendar).toBeUndefined()
  })

  it.each(["missing checks", "no response", "only sibling checked"])("bounds Gmail progress for %s and offers a read-only retry", reason => {
    const { client, sent, last, list, push } = harness(<NeedsYou cards />)
    list([{ ...gmail, accounts: [personal] }])
    act(() => { client.send({ type: "apps.connect", slug: "gmail" }) })
    push({ type: "apps.connect", id: last("apps.connect").id, connection_key: work.key, url: "https://example.test/gmail" })
    push({ type: "apps", apps: [both] })
    if (reason !== "no response") {
      push({ type: "feed", id: last("feed.get").id, items: [], ...(reason === "only sibling checked" && {
        checks: [{ slug: "gmail", key: personal.key, checked_at: Date.now(), status: "ok" }],
      }) })
    }
    act(() => vi.advanceTimersByTime(16_000))
    expect(client.state.connectingApps.gmail).toBeUndefined()
    expect(document.body.textContent).toMatch(/Gmail · Work.*(Not checked|Couldn't check)/)
    expect(document.body.textContent).not.toContain("Nothing needs you")
    act(() => [...document.querySelectorAll("button")].find(b => b.textContent === "Retry")!.click())
    expect(last("feed.get")).toMatchObject({ retry: true })
    expect(sent.filter(m => m.type === "apps.connect")).toHaveLength(1)
  })
})

describe("verified removal", () => {
  it("never claims an unconfirmed removal is checked or sends another removal for it", () => {
    const { client, sent, push, last, list } = harness(<NeedsYou cards />)
    list([{ ...gmail, accounts: [personal, { ...work, removal: "unconfirmed" }] }])
    push({ type: "feed", id: last("feed.get").id, items: [], checks: [{ slug: "gmail", key: personal.key, checked_at: Date.now(), status: "ok" }] })
    expect(client.state.checks.some(c => c.key === work.key)).toBe(false)
    expect(document.body.textContent).not.toContain("Nothing needs you")
    client.removeAccount("gmail", work.key)
    expect(sent.some(m => m.type === "apps.remove")).toBe(false)
  })

  it("replaces the cold inventory when the Mac first identifies the account", () => {
    const { client, last, push, list } = harness()
    push({ type: "settings", settings: { epoch: "open", apps: [] } })
    const first = last("apps.list")
    push({ type: "settings", settings: { epoch: "open", account_key: "known", apps: [] } })
    expect(last("apps.list").id).not.toBe(first.id)
    list([both])
    push({ type: "apps", id: first.id, apps: [] })
    expect(client.state.apps).toEqual([both])
  })

  it("requests retained receipts on reopen and applies a closed-window removal once", () => {
    const first = harness()
    first.list([both])
    const items = [work, personal].map(({ account, key }) => ({ app: gmail.slug, id: account, connection_key: key, title: account, at: Date.now() }))
    first.push({ type: "feed", items })
    act(() => vi.advanceTimersByTime(700))
    first.client.dispose()
    const { client, push, sent, last } = harness()
    expect(client.state.feed.map(f => f.id)).toEqual(["Work", "Personal"])
    expect(last("apps.list")).toMatchObject({ removal_history: true })
    const inventory = { type: "apps", apps: [{ ...gmail, accounts: [personal] }], removals: [{ slug: "gmail", key: work.key }] }
    push({ ...inventory, id: last("apps.list").id })
    expect(client.state.feed.map(f => f.id)).toEqual(["Personal"])
    const reads = sent.filter(m => m.type === "feed.get").length
    client.loadApps()
    push({ ...inventory, id: last("apps.list").id })
    expect(sent.filter(m => m.type === "feed.get")).toHaveLength(reads)
    expect(sent.some(m => m.type === "apps.remove")).toBe(false)
    expect(harness().client.state.feed.map(f => f.id)).toEqual(["Personal"])
  })

  it("settles deferred removal independently of a superseded list but never across homes", () => {
    const { client, push, list, last } = harness()
    list([both])
    const receipt = { type: "apps", apps: [], removals: [{ slug: gmail.slug, key: work.key }] }
    client.loadApps()
    const old = last("apps.list").id
    client.loadApps()
    list([both, calendar])
    push({ ...receipt, id: old })
    expect(client.state.apps.map(a => a.slug)).toEqual(["gmail", "googlecalendar"])
    expect(client.state.apps[0].accounts).toEqual([personal])
    push({ type: "snapshot.clear" })
    client.loadApps()
    list([both])
    push({ ...receipt, id: old })
    expect(client.state.apps).toEqual([both])
  })

  it("removes a removed account's calendar from an open Calendar grid", () => {
    const { client, push, sent } = harness()
    const from = new Date(2026, 11, 1).getTime(), to = new Date(2026, 11, 8).getTime()
    client.browseCalendar(from, to)
    const grid = sent.filter(m => m.type === "calendar.get").at(-1) as { id: string }
    const calendars = [{ id: "work-cal", name: "Work", source: "googlecalendar", connection_key: work.key, color: "#000", writable: true, shown: true },
      { id: "home-cal", name: "Home", source: "googlecalendar", connection_key: personal.key, color: "#000", writable: true, shown: true }]
    const events = [{ id: "w", calendar: "work-cal", title: "Work sync", start: from + 3_600_000, end: from + 7_200_000 },
      { id: "h", calendar: "home-cal", title: "Dinner", start: from + 3_600_000, end: from + 7_200_000 }]
    push({ type: "calendar", id: grid.id, from, to, calendars, events })
    expect(client.state.calendarGrid?.events.map(e => e.id)).toEqual(["w", "h"])
    push({ type: "apps", apps: [{ ...calendar, accounts: [personal] }], removed: { slug: "googlecalendar", key: work.key } })
    expect(client.state.calendarGrid?.events.map(e => e.id)).toEqual(["h"])
    expect(client.state.calendarGrid?.calendars.map(c => c.id)).toEqual(["home-cal"])
  })

  it("removes a removed account's calendar from a Calendar grid that is refreshing, even if the refresh fails", () => {
    const { client, push, sent } = harness()
    const from = new Date(2026, 11, 1).getTime(), to = new Date(2026, 11, 8).getTime()
    client.browseCalendar(from, to)
    const grid = () => sent.filter(m => m.type === "calendar.get" && m.id.startsWith("grid-")).at(-1) as { id: string }
    const calendars = [{ id: "work-cal", name: "Work", source: "googlecalendar", connection_key: work.key, color: "#000", writable: true, shown: true },
      { id: "home-cal", name: "Home", source: "googlecalendar", connection_key: personal.key, color: "#000", writable: true, shown: true }]
    const events = [{ id: "w", calendar: "work-cal", title: "Work sync", start: from + 3_600_000, end: from + 7_200_000 },
      { id: "h", calendar: "home-cal", title: "Dinner", start: from + 3_600_000, end: from + 7_200_000 }]
    push({ type: "calendar", id: grid().id, from, to, calendars, events })
    client.browseCalendar(from, to, true)
    expect(client.state.calendarGrid?.events.map(e => e.id)).toEqual(["w", "h"])
    push({ type: "apps", apps: [{ ...calendar, accounts: [personal] }], removed: { slug: "googlecalendar", key: work.key } })
    expect(client.state.calendarGrid?.events.map(e => e.id)).toEqual(["h"])
    push({ type: "error", id: grid().id, error: "Timed out" })
    expect(client.state.calendarGrid?.events.map(e => e.id)).toEqual(["h"])
    expect(client.state.calendarGrid?.calendars.map(c => c.id)).toEqual(["home-cal"])
  })

  it("retries a missed Home stream read past incomplete cache", () => {
    const { push, last, list, sent } = harness(<HomeStream go={() => {}} needsConnect={false} limit={5} />)
    list([{ ...gmail, accounts: [personal] }, calendar])
    push({ type: "error", id: last("calendar.get").id, error: "Timed out" })
    push({ type: "feed", id: last("feed.get").id, items: [], partial: ["gmail"] })
    act(() => (document.querySelector('button[aria-label="Retry calendar"]') as HTMLButtonElement).click())
    act(() => (document.querySelector('button[aria-label="Retry feed"]') as HTMLButtonElement).click())
    expect(last("calendar.get")).toMatchObject({ retry: true })
    expect(sent.filter(m => m.type === "feed.get").at(-1)).toMatchObject({ retry: true })
  })

  it("says on Home and first in the Inbox that Gmail couldn't be checked, and when it last was", () => {
    const item = { id: "gmail:1", kind: "reply", app: "gmail", title: "Contract question", at: Date.now(), from: { name: "Priya" } }
    for (const view of [<HomeStream go={() => {}} needsConnect={false} limit={5} />, <NeedsYou full />]) {
      const { client, push, last, list } = harness(view)
      list([{ ...gmail, accounts: [work] }])
      push({ type: "feed", id: last("feed.get").id, items: [item], checks: [{ slug: "gmail", key: work.key, checked_at: Date.now(), status: "ok" }] })
      expect(document.body.textContent).not.toMatch(/Couldn.t check/)
      push({ type: "feed", items: [item], partial: ["gmail"], checks: [{ slug: "gmail", key: work.key, checked_at: Date.now(), status: "failed", last_success: Date.now() - 12 * 60_000 }] })
      expect(client.state.feed.map(({ id }) => id)).toEqual(["gmail:1"])
      expect(document.body.textContent).toMatch(/Couldn.t check.*Last checked/)
      if (view.type === NeedsYou) expect(document.body.textContent).toMatch(/Couldn.t check.*Contract question/)
      else expect(document.body.textContent).toContain("Couldn’t check Gmail · Last checked 12 min ago")
      roots.splice(0).forEach(remove => remove())
    }
  })

  it("says it couldn't check once two looks in a row fail outright, and asks again when one works", () => {
    const { client, sent, push, last, list } = harness()
    list([{ ...gmail, accounts: [work] }])
    push({ type: "feed", id: last("feed.get").id, items: [], checks: [{ slug: "gmail", key: work.key, checked_at: Date.now(), status: "ok" }] })
    const look = (type: "ok" | "error") => { client.checkMail(); push({ type, id: last("feed.get").id, ...(type === "error" ? { error: "Couldn't check connected apps." } : {}) }) }
    look("error"); look("ok"); look("error")
    expect(client.state.errors["load-feed"]).toBeUndefined()
    look("error")
    expect(client.state.errors["load-feed"]).toBe("Couldn't check connected apps.")
    const before = sent.length
    look("ok")
    expect(sent.slice(before + 1)).toMatchObject([{ type: "feed.get", mail: true }])
    expect(sent.at(-1)).not.toHaveProperty("check")
  })

  it.each([["partial", "Check incomplete"], ["failed", "Couldn’t check"]])("shows a %s Calendar check in the Home stream and retries it", (status, copy) => {
    const { push, last, list } = harness(<HomeStream go={() => {}} needsConnect={false} limit={5} />)
    list([{ ...calendar, accounts: [personal] }])
    push({ type: "feed", id: last("feed.get").id, items: [] })
    const { id, from, to } = last("calendar.get") as { id: string; from: number; to: number }
    push({ type: "calendar", id, from, to, calendars: [], events: [], checks: [{ slug: "googlecalendar", key: personal.key, checked_at: Date.now(), status }] })
    expect(document.body.textContent).toContain(`Google Calendar · Personal · ${copy}`)
    act(() => (document.querySelector('button[aria-label="Retry calendar"]') as HTMLButtonElement).click())
    expect(last("calendar.get")).toMatchObject({ retry: true })
  })

  it("drops an in-flight Remove from the previous Home when a new Home lists the same key", () => {
    const { client, push, list, last } = harness()
    list([both])
    client.removeAccount("gmail", work.key)
    const request = last("apps.remove")
    expect(client.state.removing).toEqual([work.key])
    push({ type: "snapshot.clear" })
    expect(client.state.removing).toEqual([])
    client.loadApps()
    list([both])
    push({ type: "apps", id: request.id, apps: [{ ...gmail, accounts: [personal] }], removed: { slug: "gmail", key: work.key } })
    push({ type: "error", id: request.id, error: "Removal not confirmed" })
    expect(client.state.apps).toEqual([both])
    expect(client.state.removing).toEqual([])
    expect(Object.keys(client.state.errors ?? {}).some(k => k.includes(work.key))).toBe(false)
  })

  it("forgets what he taught about a mailbox that left, and keeps what he taught in another", () => {
    const { client, push, list } = harness()
    const box = (n: string) => "gmail:" + n.repeat(64)
    const row = (n: string, key: string) => ({ id: box(n) + ":1", app: "gmail", kind: "reply", title: "Hi", at: 1, connection_key: key })
    const one = (n: string) => ({ box: box(n), app: "gmail", id: "crew@brew.test", name: "Brew", needs: false })
    list([{ ...gmail, accounts: [work, personal] }])
    push({ type: "feed", items: [row("a", work.key), row("b", personal.key)] })
    push({ type: "feed.mutes", id: "mutes", senders: [], taught: [one("a"), one("b")] })
    push({ type: "apps", apps: [{ ...gmail, accounts: [personal] }], removed: { slug: "gmail", key: work.key, mailKey: "a".repeat(64) } })
    expect(client.state.taught.map(({ box }) => box)).toEqual([box("b")])
    const gone = harness()
    gone.list([{ ...gmail, accounts: [work] }])
    gone.push({ type: "feed.mutes", id: "mutes", senders: [], taught: [one("a")] })
    expect(gone.client.state.taught).toHaveLength(1)
    gone.push({ type: "apps", apps: [] })
    gone.list([])
    expect(gone.client.state.taught).toEqual([])
    gone.push({ type: "feed.mutes", id: "again", senders: [], taught: [one("a")] })
    expect(gone.client.state.taught).toEqual([])
  })

  it("removes Gmail prep, not the event, even if Calendar refresh fails", () => {
    const { client, last, push, list } = harness()
    list([{ ...gmail, accounts: [work] }, calendar])
    const thread = { app: "gmail", kind: "thread", title: "Private agenda", url: "https://example.test/thread" }
    const event = { id: "meeting", calendar: "event-source", title: "Meeting", prep: [thread] }
    const frame = { type: "calendar", part: "brain", calendars: [{ id: "event-source", source: "googlecalendar" }], events: [event] }
    push({ ...last("calendar.get"), ...frame })
    expect(client.state.calendar?.events[0].prep).toEqual([thread])
    push({ type: "apps", apps: [calendar], removed: { slug: "gmail", key: work.key } })
    push({ type: "error", id: last("calendar.get").id, error: "No calendar response" })
    expect(client.state.calendar?.events[0]).toMatchObject({ title: "Meeting" })
    expect(client.state.calendar?.events[0].prep?.length ?? 0).toBe(0)
    push({ ...last("calendar.get"), ...frame, id: undefined })
    expect(client.state.calendar?.events[0].prep?.length ?? 0).toBe(0)
  })

  it("accepts a same-home late receipt and fences pre-removal app lists without repeating the delete", () => {
    const { client, sent, last, push, list } = harness()
    list([both])
    push({ type: "feed", items: [{ app: "gmail", id: "old", connection_key: work.key }] })
    client.removeAccount("gmail", work.key)
    const id = last("apps.remove").id
    act(() => vi.advanceTimersByTime(16_000))
    expect(client.state.errors["remove-" + work.key]).toBeTruthy()
    const older = last("apps.list").id
    push({ type: "apps", id, apps: [{ ...gmail, accounts: [personal] }], removed: { slug: "gmail", key: work.key } })
    push({ type: "apps", id: older, apps: [both] })
    expect(client.state.feed).toEqual([])
    expect(client.state.apps[0].accounts).toEqual([personal])
    expect(client.state.errors["remove-" + work.key]).toBeUndefined()
    expect(sent.filter(m => m.type === "apps.remove")).toHaveLength(1)
  })

  it("applies the confirmed removal without restoring the receipt's older inventory", () => {
    const { client, last, push, list } = harness()
    list([both])
    push({ type: "feed", items: [{ app: "gmail", id: "old", connection_key: work.key }] })
    client.removeAccount("gmail", work.key)
    push({ type: "apps", apps: [both, calendar] })
    push({ type: "apps", id: last("apps.remove").id, apps: [{ ...gmail, accounts: [personal] }], removed: { slug: "gmail", key: work.key } })
    expect(client.state.feed).toEqual([])
    expect(client.state.removing).toEqual([])
    expect(client.state.apps.map(a => a.slug)).toEqual(["gmail", "googlecalendar"])
    expect(client.state.apps[0].accounts).toEqual([personal])
  })

  it("clears only the removed mailbox immediately, including drafts and saved rows, without accepting late pushes", () => {
    const { client, push, list } = harness()
    list([both])
    const items = [work, personal].map(({ key, account }) => ({ id: account, app: "gmail", kind: "reply", connection_key: key, title: account, at: Date.now() }))
    push({ type: "feed", items })
    push({ type: "suggestions", suggestions: items.map(i => ({ ...i, kind: "offer" })) })
    client.setReplyDraft("Work", "Not sent")
    client.setReplyDraft("Personal", "Keep me")
    client.loadFeedDetail("Work")
    vi.advanceTimersByTime(600)
    push({ type: "apps", apps: [{ ...gmail, accounts: [personal] }], removed: { slug: "gmail", key: work.key } })
    expect(client.state.feed.map(f => f.id)).toEqual(["Personal"])
    expect(client.state.replyEdits).toEqual({ Personal: "Keep me" })
    expect(client.state.suggestions.map(f => f.id)).toEqual(["Personal"])
    const restored = harness().client
    expect(restored.state.feed.map(f => f.id)).toEqual(["Personal"])
    expect(restored.state.suggestions.map(f => f.id)).toEqual(["Personal"])
    push({ type: "feed", items })
    push({ type: "suggestion", suggestion: { ...items[0], kind: "offer" } })
    expect(client.state.feed.map(f => f.id)).toEqual(["Personal"])
    expect(client.state.suggestions.map(f => f.id)).toEqual(["Personal"])
  })

  it.each([["whose sign-in ended", [personal, { ...work, status: "needs_auth" }]], ["that left the list", [personal]]])("drops the mail and any email still opening of a mailbox %s, keeps it out, and shows it once it is back", (_, accounts) => {
    const { client, sent, push, list, last } = harness()
    list([both])
    const items = [work, personal].map(({ key, account }) => ({ id: `gmail:${key}:1`, app: "gmail", kind: "reply", connection_key: key, title: account, at: Date.now() }))
    const mail = items.map(item => ({ ...item, id: item.id + "m", mail_kind: "person", matters: true }))
    const titles = () => [client.state.feed, client.state.mail ?? [], client.state.suggestions].map(rows => rows.map(row => row.title))
    push({ type: "feed", items, mail })
    push({ type: "suggestions", suggestions: items.map(item => ({ ...item, kind: "offer" })) })
    client.setReplyDraft(items[0].id, "Not sent")
    client.loadFeedDetail(mail[0].id)
    const detail = last("feed.detail")
    push({ type: "apps", apps: [{ ...gmail, accounts }] })
    expect(titles()).toEqual([["Personal"], ["Personal"], ["Personal"]])
    push({ type: "feed.detail", id: detail.id, item: { ...mail[0], thread: [] } })
    push({ type: "feed", items, mail })
    push({ type: "suggestions", suggestions: items.map(item => ({ ...item, kind: "offer" })) })
    expect(titles()).toEqual([["Personal"], ["Personal"], ["Personal"]])
    expect(harness().client.state.mail?.map(row => row.title)).toEqual(["Personal"])
    expect(client.state.replyEdits[items[0].id]).toBe("Not sent")
    const asked = sent.filter(m => m.type === "apps.list").length
    push({ type: "feed", items, mail, checks: [{ slug: "gmail", key: work.key, status: "ok", checked_at: Date.now() }] })
    expect(sent.filter(m => m.type === "apps.list").length).toBe(asked + 1)
    list([both])
    push({ type: "feed", items, mail })
    expect(titles().slice(0, 2)).toEqual([["Work", "Personal"], ["Work", "Personal"]])
  })

  it("keeps out a mailbox that left the list before it showed any mail, and asks for the apps when the only one is back", () => {
    const { client, sent, push, list, last } = harness()
    list([both])
    const items = [work, personal].map(({ key, account }) => ({ id: `gmail:${key}:1`, app: "gmail", kind: "reply", connection_key: key, title: account, at: Date.now() }))
    const titles = () => client.state.feed.map(row => row.title)
    push({ type: "suggestions", suggestions: [{ ...items[0], kind: "offer" }] })
    push({ type: "apps", apps: [{ ...gmail, accounts: [personal] }] })
    expect(client.state.suggestions).toEqual([])
    push({ type: "feed", items })
    expect(titles()).toEqual(["Personal"])
    for (let n = 0; n < 2; n++) {
      client.loadApps()
      list([])
    }
    expect(titles()).toEqual([])
    const asked = sent.filter(m => m.type === "apps.list").length
    push({ type: "feed", items, checks: [{ slug: "gmail", key: personal.key, status: "ok", checked_at: Date.now() }] })
    expect(sent.filter(m => m.type === "apps.list").length).toBe(asked + 1)
    list([both])
    push({ type: "feed", id: last("feed.get").id, items })
    expect(titles()).toEqual(["Work", "Personal"])
  })

  it("takes a lost mailbox's mail out of a morning brief that was already open, and out of the saved Home", () => {
    const { client, push, list } = harness()
    list([both])
    const items = [work, personal].map(({ key, account }) => ({ id: `gmail:${key}:1`, app: "gmail", kind: "reply", connection_key: key, title: account, at: Date.now() }))
    push({ type: "suggestions", suggestions: [{ id: "brief", kind: "brief", title: "Your morning", at: Date.now(), items }] })
    act(() => { vi.advanceTimersByTime(5_000) })
    const brief = (from: typeof client) => from.state.suggestions[0]?.items?.map(item => item.title)
    expect(brief(client)).toEqual(["Work", "Personal"])
    push({ type: "apps", apps: [{ ...gmail, accounts: [personal, { ...work, status: "needs_auth" }] }] })
    expect(brief(client)).toEqual(["Personal"])
    expect(brief(harness().client)).toEqual(["Personal"])
  })

  it("takes a lost mailbox's mail out of a search, even one only the search had shown", () => {
    const { client, push, list, last } = harness()
    list([{ ...gmail, accounts: [personal] }])
    push({ type: "connection", state: "online" })
    push({ type: "features", types: ["feed.find"] })
    const items = [work, personal].map(({ key, account }) => ({ id: `gmail:${key}:1`, app: "gmail", kind: "reply", connection_key: key, title: account, at: Date.now(), mail_kind: "person", matters: true }))
    client.searchMail("contract")
    push({ type: "feed.found", id: last("feed.find").id, items })
    expect(client.state.mailSearch?.rows?.map(row => row.title)).toEqual(["Work", "Personal"])
    client.keepFound(client.state.mailSearch!.rows![0])
    client.loadApps()
    list([{ ...gmail, accounts: [personal] }])
    expect(client.state.mailSearch?.rows?.map(row => row.title) ?? []).not.toContain("Work")
    expect(client.state.foundMail).toEqual([])
  })

  it("doesn't bring back a lost mailbox's mail from the saved Home when only the Mail list had any", () => {
    const { push, list } = harness()
    list([both])
    const mail = [work, personal].map(({ key, account }) => ({ id: `gmail:${key}:1`, app: "gmail", kind: "reply", connection_key: key, title: account, at: Date.now(), mail_kind: "person", matters: true }))
    push({ type: "feed", items: [], mail })
    act(() => { vi.advanceTimersByTime(5_000) })
    push({ type: "apps", apps: [{ ...gmail, accounts: [personal, { ...work, status: "needs_auth" }] }] })
    expect(harness().client.state.mail?.map(row => row.title)).toEqual(["Personal"])
  })

  it("sends one scoped request only for a current account, never falling back to slug removal", () => {
    const { client, sent, push, list, last } = harness()
    list([gmail])
    client.removeAccount("gmail", work.key)
    expect(sent.some(m => m.type.startsWith("apps.remove"))).toBe(false)
    client.loadApps()
    list([both])
    client.removeAccount("gmail", work.key)
    client.removeAccount("gmail", work.key)
    expect(sent.filter(m => m.type === "apps.remove")).toEqual([expect.objectContaining({ slug: "gmail", key: work.key })])
    push({ type: "apps", id: last("apps.remove").id, apps: [both] })
    expect(client.state.errors["remove-" + work.key]).toBeTruthy()
    expect(client.state.apps).toEqual([both])
    expect(sent.some(m => m.type === "apps.disconnect")).toBe(false)
  })

  it("keeps a sibling's morning brief item during removal, stale reopen and late replacement", () => {
    const { client, push, list } = harness()
    list([both])
    const brief = { id: "brief", title: "Morning", kind: "brief", at: Date.now(), items:
      [personal, work].map(({ key, account }) => ({ app: "gmail", title: account, connection_key: key })) }
    push({ type: "suggestions", suggestions: [brief] })
    push({ type: "apps", apps: [{ ...gmail, accounts: [personal] }], removed: { slug: "gmail", key: work.key } })
    expect(client.state.suggestions[0]?.items?.map(i => i.title)).toEqual(["Personal"])
    push({ type: "suggestions", suggestions: [brief] })
    expect(client.state.suggestions[0]?.items?.map(i => i.title)).toEqual(["Personal"])
    expect(harness().client.state.suggestions[0]?.items?.map(i => i.title)).toEqual(["Personal"])
  })

  it("clears a removed calendar's clash from a retained event even when the other meeting already started", () => {
    const { client, push, list, last } = harness()
    list([{ ...calendar, accounts: [work] }])
    const item = { app: "remy", title: "Lunch", due_at: Date.now() + 60_000, why: "At noon, when you also have Work review" }
    push({ type: "suggestions", suggestions: [{ id: "brief", kind: "brief", title: "Morning", at: Date.now(), items: [item] }] })
    push({ type: "apps", apps: [], removed: { slug: "googlecalendar", key: work.key } })
    push({ type: "error", id: last("suggestions.get").id, error: "Refresh unavailable" })
    expect(client.state.suggestions[0]?.items).toEqual([{ ...item, why: "At noon" }])
  })
})
