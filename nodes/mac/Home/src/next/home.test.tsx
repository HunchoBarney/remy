// @vitest-environment happy-dom
import { act, useState } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import { mockCardOffers } from "@/bridge/mock-cards"
import { ROOM_KEY, writeSnapshot } from "@/bridge/snapshot"
import type { ConnectedApp, Inbound, Task, TaskList } from "@/bridge/types"
import { LATE_MS } from "@/components/held"
import { NewRows } from "@/components/row"
import { TooltipProvider } from "@/components/ui/tooltip"
import { RemyProvider } from "@/state"
import { dueAt } from "@/lib/format"
import { MAIL_FALLBACK_MS, resetMailFallback } from "@/lib/mail-fallback"
import { task } from "@/work/from-core"
import { inHours } from "@/views/home"
import { MockWork } from "@/work/mock"
import { WorkProvider, WorkStore } from "@/work/store"
import { HomeArea, HomeSide } from "./home"
import { snoozes } from "./reminders"
import { Route } from "./route"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
vi.mock("@number-flow/react", () => ({ default: ({ value }: { value: number }) => value }))
delete (Element.prototype as Partial<Element>).animate
let root: Root | undefined
const source = new MockWork("live")
const close = () => { act(() => root?.unmount()); document.body.innerHTML = ""; localStorage.clear() }
afterEach(close)

let push: (...messages: object[]) => Promise<void>
let send = vi.fn()
async function open(page: string | undefined, work: MockWork, ...messages: object[]) {
  let receive: (message: Inbound) => void = () => {}
  push = (...messages) => act(async () => { for (const message of messages) receive(message as Inbound) })
  send = vi.fn()
  const client = new RemyClient({ send, subscribe: (l) => { receive = l; return () => {} } })
  client.start()
  const el = document.body.appendChild(document.createElement("div"))
  root = createRoot(el)
  function Page() {
    const [route] = useState(() => new Route({ area: "home", page }))
    return <><HomeSide route={route} /><main><NewRows value={null}><HomeArea route={route} container={null} /></NewRows></main></>
  }
  await act(async () => root!.render(<TooltipProvider><RemyProvider client={client}><WorkProvider store={new WorkStore(work)}><Page /></WorkProvider></RemyProvider></TooltipProvider>))
  await push({ type: "connection", state: "online" }, ...messages)
  return el
}

const gmail = { type: "apps", apps: [{ slug: "gmail", name: "Gmail", status: "connected" }] }
const mail = (n: number, more = {}) => ({ id: "f" + n, app: "gmail", kind: "reply", from: { name: "Person " + n }, title: "Question " + n, at: Date.now() - n, ...more })

it("counts what waits on him the same in the sidebar, on Home and on the Needs you page, and shows Remy's draft on both", async () => {
  const feed = { type: "feed", items: [mail(1, { draft: "Yes, Tuesday works." }), mail(2, { kind: "promised", reply_expected: false }), mail(3, { kind: "waiting" }), mail(4, { app: "github", kind: "review", bundle: "github" })] }
  const requests = source.read().requests.length
  expect(requests).toBeGreaterThan(0)
  for (const page of [undefined, "needs"]) {
    const el = await open(page, source, gmail, feed)
    const main = el.querySelector("main")!
    const counted = [...el.querySelectorAll("[role=navigation] button")].find((b) => b.textContent!.startsWith("Needs you"))!
    expect(counted.textContent).toBe("Needs you" + (requests + 2))
    if (!page) expect(main.textContent).toContain("All " + (requests + 2))
    else {
      expect(main.querySelector('[aria-label="Direction"]')?.textContent).toBe(`For you ${requests + 2}Waiting on others 1`)
      const cards = [...main.querySelectorAll("article")]
      expect(cards).toHaveLength(requests)
      expect(cards.at(-1)!.compareDocumentPosition(main.querySelector("[data-item]")!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
      expect(main.querySelectorAll("[data-item]")).toHaveLength(2)
    }
    const row = main.querySelector('[data-item="f1"]')!
    expect(row.textContent).toContain("Draft: Yes, Tuesday works.")
    expect(row.textContent).toContain("Review")
    close()
  }
})

it("offers to draft a reply only while Needs you doesn't show one drafted, and keeps every other offer", async () => {
  const offer = (id: string, ...kinds: string[]) => ({ id: "gmail.next:" + id, kind: "offer", title: "Offer " + id, at: Date.now(), mail_actions: kinds.map((kind) => ({ kind, label: kind })) })
  const feed = { type: "feed", items: [mail(1, { draft: "Yes, Tuesday works." }), mail(2), mail(3, { draft: "Sounds good." })] }
  for (const [offered, seen] of [[offer("f1", "draft_reply"), false], [offer("f2", "draft_reply"), true], [offer("f3", "draft_reply", "reminder"), true]] as const) {
    const el = await open(undefined, source, gmail, feed, { type: "suggestions", suggestions: [offered] })
    expect(el.querySelector("main")!.textContent!.includes(offered.title)).toBe(seen)
    close()
  }
})

it("counts a call that needs his yes once everywhere, and shows its card above the requests", async () => {
  const feed = { type: "feed", items: [mail(1), mail(3, { kind: "waiting" })] }, at = Date.now()
  const call = { id: "c1", direction: "out", kind: "business", who: "Juniper Room", number: "+14155550142", purpose: "ask for a table", action: "a1", state: "asking", at }
  const work = new MockWork("live"), read = work.read()
  work.read = ((now) => () => now)({ ...read, requests: [...read.requests, { id: "call_c1_a1", agent: "remy", kind: "call" as const, title: "Call Juniper Room?", yes: "Call", at, thread: "thr_call_c1" }] })
  await import("@/components/phone-cards")
  for (const page of [undefined, "needs"]) {
    const el = await open(page, work, gmail, feed, { type: "features", types: ["phone.v1"] })
    const { id } = send.mock.calls.map(([m]) => m).find((m) => m.type === "phone.get")
    await push({ type: "phone", id, phone: { number: "+14155550100", pin_set: true, quiet: { from: "22:00", to: "08:00" }, call_me: true, other_phones: false, calls_for_you: true, day_minutes: 60, used_minutes: 12, calls: [call], requests: [] } })
    const main = el.querySelector("main")!, total = read.requests.length + 2
    expect([...el.querySelectorAll("[role=navigation] button")].find((b) => b.textContent!.startsWith("Needs you"))!.textContent).toBe("Needs you" + total)
    expect(main.textContent).toContain(page ? `For you ${total}` : `All ${total}`)
    const shown = () => main.querySelectorAll("[role=group][aria-label='Phone call: Juniper Room']")
    await vi.waitFor(async () => { await act(async () => {}); expect(shown().length).toBeGreaterThan(0) })
    const cards = shown()
    expect(cards).toHaveLength(1)
    await vi.waitFor(async () => { await act(async () => {}); expect(main.querySelector("article[aria-label='Call Juniper Room?']")).toBeNull() })
    expect(cards[0].compareDocumentPosition(main.querySelector("article")!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    close()
  }
}, 30_000)

it("keeps notices off every row and button in his lists, on Home and on the Needs you page", async () => {
  for (const page of [undefined, "needs"]) {
    const el = await open(page, source, gmail, { type: "feed", items: [mail(1), mail(2, { kind: "promised", reply_expected: false })] })
    const listed = [...el.querySelectorAll("main section :is(button, [data-press-row])")]
    expect(listed.length).toBeGreaterThan(3)
    expect(listed.filter((one) => !one.closest("[data-above-notices], .day-column")).map((one) => one.textContent)).toEqual([])
    close()
  }
})

it("keeps the total and the way to the page on Home when only request cards wait", async () => {
  const el = await open(undefined, source, gmail, { type: "feed", items: [] })
  const needs = el.querySelector('main section[aria-label="Needs you"]')!
  expect(needs.textContent).toContain("All " + source.read().requests.length)
  await act(async () => [...needs.querySelectorAll("button")].find((b) => b.textContent!.startsWith("All "))!.click())
  expect(el.querySelector("main [data-home]")).toBeNull()
  expect(el.querySelector('main section[aria-label="Needs you"]')).not.toBeNull()
})

it("says so on the Needs you page when a check failed and nothing else is there", async () => {
  const el = await open("needs", new MockWork("empty"), gmail, { type: "feed", items: [], partial: ["gmail"], checks: [{ slug: "gmail", checked_at: Date.now(), status: "failed", last_success: Date.now() - 720_000 }] })
  expect(el.querySelector('main section[aria-label="Needs you"]')!.textContent).toContain("Not everything could be checked")
})

it("keeps an answer he is typing into a request when the first mail row arrives", async () => {
  const el = await open(undefined, source, gmail, { type: "feed", items: [] })
  const field = el.querySelector<HTMLInputElement>("main article input")!
  await push({ type: "feed", items: [mail(1)] })
  expect(el.querySelector('[data-item="f1"]')).not.toBeNull()
  expect(el.querySelector("main article input")).toBe(field)
})

it("says so, with Retry, when what the bots asked for hasn't loaded after 10 seconds", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  try {
    const work = new MockWork("empty"), reload = vi.fn()
    work.read = ((now) => () => now)({ ...work.read(), loading: true })
    const main = (await open("needs", Object.assign(work, { reload }), gmail, { type: "feed", items: [] })).querySelector("main")!
    const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
    await pass(9_900)
    expect(main.querySelector('[data-slot="skeleton"]')).not.toBeNull()
    await pass(200)
    expect(main.querySelector('[data-slot="skeleton"]')).toBeNull()
    expect(main.querySelector("[role=alert]")!.textContent).toContain("Couldn’t load what your bots asked for")
    await act(async () => main.querySelector<HTMLButtonElement>("[role=alert] button")!.click())
    expect(reload).toHaveBeenCalledOnce()
    expect(main.querySelector('[data-slot="skeleton"]')).not.toBeNull()
  } finally { vi.useRealTimers() }
})

it("waits for both reads after reconnect, then counts the late question and moved invite once", async () => {
  const apps = [...gmail.apps, { slug: "googlecalendar", name: "Google Calendar", status: "connected" }]
  const latest = (type: string) => send.mock.calls.map(([m]) => m).filter(m => m.type === type).at(-1)
  const check = (slug: string) => ({ slug, status: "ok", checked_at: Date.now() })
  const calendar = (incomplete: string[] = []) => ({ ...latest("calendar.get"), type: "calendar", events: [], calendars: [], checks: [check("googlecalendar")], incomplete })
  const ready = { type: "feed", items: [], checks: [check("gmail")] }
  for (const page of [undefined, "needs"]) {
    const el = await open(page, new MockWork("empty"))
    const needs = () => el.querySelector('main section[aria-label="Needs you"]')!.textContent
    await push({ type: "apps", id: latest("apps.list").id, apps }, ready)
    expect(needs()).toContain("Checking…")
    await push(calendar(["Google Calendar"]))
    expect(needs()).toContain("Not everything could be checked")

    await push({ type: "connection", state: "offline" }, { type: "connection", state: "online" })
    await push({ type: "apps", id: latest("apps.list").id, apps }, calendar())
    expect(needs()).toContain("Checking…")
    await push({ type: "feed", id: latest("feed.get").id, items: [], partial: ["gmail"], reading: ["gmail"] })
    expect(needs()).toContain("Checking…")
    await push({ ...ready, partial: ["gmail"], checks: [{ ...check("gmail"), status: "failed" }] })
    expect(needs()).toContain("Not everything could be checked")
    await push(ready)
    expect(needs()).toContain(page ? "Nothing needs you" : "Nothing right now")

    const question = mail(51, { title: "Approve before noon?", reply_expected: true, due_at: Date.now() + 600_000 })
    const invite = { id: "moved", app: "googlecalendar", kind: "invite", title: "Review moved an hour later", at: Date.now(), due_at: Date.now() + 7_200_000, end_at: Date.now() + 9_000_000 }
    const feed = { ...ready, items: [question, invite], mail: [{ ...question, matters: true, mail_kind: "person" }] }
    await push({ ...feed, items: [question, { ...invite, title: "Earlier review", due_at: invite.due_at - 3_600_000, end_at: invite.end_at - 3_600_000 }] })
    await push(feed)
    expect(needs()).not.toContain("Earlier review")
    expect(needs()).toContain(invite.title)
    expect(el.querySelectorAll('main [data-item="f51"]')).toHaveLength(1)
    expect(el.querySelectorAll('main [data-item="moved"]')).toHaveLength(1)
    expect(el.querySelector('[data-item="f51"]')!.textContent).toContain("Reply")
    expect(el.querySelector('[data-item="moved"]')!.textContent).toContain("Accept")
    expect([...el.querySelectorAll("[role=navigation] button")].some(b => b.textContent === "Needs you2")).toBe(true)
    if (!page) expect(needs()).toContain("All 2")
    await push({ type: "apps", apps: [apps[0], { ...apps[1], status: "needs_auth" }] }, ready)
    expect(needs()).toContain("Not everything could be checked")
    close()
  }
})

it("doesn't tell him nothing needs him while a question is being judged", async () => {
  const question = mail(52, { reply_expected: null })
  const el = await open(undefined, new MockWork("empty"), gmail, { type: "feed", items: [question], mail: [{ ...question, mail_kind: "person", matters: true }] })
  expect(el.querySelector('main section[aria-label="Needs you"]')!.textContent).toContain("Checking…")
})

it.each(["feed first", "mail first"])("counts only the urgent question after grace with the judge off (%s)", async (order) => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })
  try {
    for (const page of [undefined, "needs"]) {
      resetMailFallback()
      const question = mail(61, { id: "gmail:a:question", connection_key: "conn", title: "4 pm or 5 pm? Please choose by noon", reply_expected: null })
      const fyi = mail(62, { id: "gmail:a:fyi", connection_key: "conn", title: "FYI: Room layout is finalized", reply_expected: null })
      const newsletter = mail(63, { id: "gmail:a:newsletter", title: "The studio newsletter", reply_expected: false })
      const rows = [
        { ...question, mail_kind: "person", matters: true, asks: true, unread: true },
        { ...fyi, mail_kind: "person", matters: true, unread: true },
        { ...newsletter, mail_kind: "newsletter", matters: false, unread: true },
      ]
      const update = "The studio published a new room map"
      const el = await open(page, new MockWork("empty"), gmail)
      const section = (title: string) => el.querySelector(`main section[aria-label="${title}"]`)!
      const decisions = () => [...section("Needs you").querySelectorAll("[data-item]")].map((row) => row.getAttribute("data-item"))
      const count = () => [...el.querySelectorAll("[role=navigation] button")].find((row) => row.textContent?.startsWith("Needs you"))!.textContent
      const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
      const inventory = send.mock.calls.map(([m]) => m).filter((m) => m.type === "apps.list").at(-1).id
      await push({ ...gmail, id: inventory })
      const feed = { type: "feed", items: [fyi, question] }
      const listing = { type: "feed", mail: rows }

      await push(order === "feed first" ? feed : listing)
      expect(decisions()).toEqual([])
      expect(count()).toBe("Needs you")
      await pass(4_000)
      await push(order === "feed first" ? listing : feed)
      await push({ type: "feed", updates: [update], updates_for: inventory })
      expect(section("Needs you").textContent).toContain("Checking…")
      expect(section("Updates")?.textContent).toContain(update)
      await pass(MAIL_FALLBACK_MS - (order === "feed first" ? 4_000 : 0) - 1)
      expect(decisions()).toEqual([])
      expect(count()).toBe("Needs you")

      await pass(1)
      expect(decisions()).toEqual([question.id])
      expect(count()).toBe("Needs you1")
      expect(section("Needs you").textContent).toContain(question.title)
      expect(section("Needs you").textContent).toContain("May need your reply")
      expect(section("Updates")?.textContent).toContain(update)
      if (!page) {
        expect(section("Needs you").textContent).toContain("All 1")
        expect(section("Mail").textContent).toContain(fyi.title)
        expect(section("Mail").textContent).toContain(newsletter.title)
      }
      await pass(4_000)
      expect(decisions()).toEqual([question.id])
      expect(count()).toBe("Needs you1")
      expect(send.mock.calls.map(([m]) => m.type)).not.toContain("feed.draft")
      close()
    }
  } finally {
    resetMailFallback()
    vi.useRealTimers()
  }
})

it.each([
  { scenario: "approval without Mail", title: "Contract redlines, need your OK" },
  { scenario: "preview without Mail", title: "Christmas Eve", preview: true },
  { scenario: "preview with Mail", title: "Christmas Eve", preview: true, withMail: true },
  { scenario: "subject with follow-up text on Home", title: "4 pm or 5 pm? Please choose by noon", lateTitle: "Friday reservation" },
  { scenario: "subject with follow-up text on Needs you", title: "4 pm or 5 pm? Please choose by noon", lateTitle: "Friday reservation", page: "needs" },
])("uses visible evidence after grace until Mail gives a verdict ($scenario)", async ({ title, preview, withMail, lateTitle, page }) => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })
  resetMailFallback()
  try {
    const item = mail(64, { id: "gmail:a:decision", connection_key: "conn", title, snippet: preview ? "Are you still coming for Christmas Eve? Dad wants to know if you're bringing the pie. Call" : undefined, reply_expected: null })
    const fyi = mail(65, { id: "gmail:a:finished", connection_key: "conn", title: "FYI: Room layout is finalized", reply_expected: null })
    const row = { ...item, title: lateTitle ?? title, snippet: undefined, mail_kind: "person", matters: true }
    const other = { ...fyi, mail_kind: "person", matters: true }
    const el = await open(page, new MockWork("empty"), gmail)
    const needs = () => el.querySelector('main section[aria-label="Needs you"]')!
    const decisions = () => [...needs().querySelectorAll("[data-item]")].map((item) => item.getAttribute("data-item"))
    const count = () => [...el.querySelectorAll("[role=navigation] button")].find((item) => item.textContent?.startsWith("Needs you"))!.textContent
    const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })

    await push({ type: "feed", items: [fyi, item], mail: withMail ? [other, row] : [other] })
    expect(needs().textContent).toContain("Checking…")
    await pass(MAIL_FALLBACK_MS - 1)
    expect(decisions()).toEqual([])
    expect(count()).toBe("Needs you")

    await pass(1)
    expect(decisions()).toEqual([item.id])
    expect(count()).toBe("Needs you1")
    expect(needs().textContent).toContain(item.title)
    if (preview) expect(needs().textContent).toContain("Are you still coming for Christmas Eve?")
    expect(needs().textContent).toContain("May need your reply")

    await pass(10_000)
    expect(decisions()).toEqual([item.id])
    expect(count()).toBe("Needs you1")
    if (!withMail) await push({ type: "feed", mail: [other, row] })
    expect(decisions()).toEqual([item.id])
    expect(count()).toBe("Needs you1")
    expect(needs().textContent).toContain("May need your reply")

    await push({ type: "feed", mail: [other, { ...row, reply_expected: false }] })
    expect(decisions()).toEqual([])
    expect(count()).toBe("Needs you")
    expect(needs().textContent).not.toContain("May need your reply")
    expect(send.mock.calls.map(([m]) => m.type)).not.toContain("feed.draft")
  } finally {
    close()
    resetMailFallback()
    vi.useRealTimers()
  }
})

it("keeps checking when a late mail update is lost and reports a failed retry", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  try {
    const el = await open(undefined, new MockWork("empty"))
    const needs = () => el.querySelector('main section[aria-label="Needs you"]')!.textContent
    const reads = () => send.mock.calls.map(([m]) => m).filter(m => m.type === "feed.get")
    const latest = (type: string) => send.mock.calls.map(([m]) => m).filter(m => m.type === type).at(-1)
    await push({ ...gmail, id: latest("apps.list").id }, { ...latest("calendar.get"), type: "calendar", events: [], calendars: [], incomplete: [] })
    await push({ type: "feed", id: latest("feed.get").id, items: [], reading: ["gmail"], partial: ["gmail"] })
    const before = reads().length
    await act(async () => { await vi.advanceTimersByTimeAsync(45_000) })
    expect(reads()).toHaveLength(before + 1)
    expect(needs()).toContain("Checking…")
    await push({ type: "error", id: reads().at(-1).id, error: "Could not read mail" })
    expect(needs()).toContain("Not everything could be checked")
  } finally { vi.useRealTimers() }
})

it.each(["feed first", "apps first"])("checks the new mailbox on cold start and reconnect: %s", async order => {
  const reads = (type: string) => send.mock.calls.map(([m]) => m).filter(m => m.type === type)
  const latest = (type: string) => reads(type).at(-1).id
  const inventory = (...keys: string[]) => ({
    ...gmail, id: latest("apps.list"), apps: [{ ...gmail.apps[0], accounts: keys.map(key => ({ key, account: key, status: "connected" })) }],
  })
  const feed = (...keys: string[]) => ({ type: "feed", items: [], checks: keys.map(key => ({ slug: "gmail", key, status: "ok", checked_at: Date.now() })) })
  for (const reconnect of [false, true]) {
    const el = await open(reconnect ? "needs" : undefined, new MockWork("empty"))
    const needs = () => el.querySelector('main section[aria-label="Needs you"]')!.textContent
    const clear = reconnect ? "Nothing needs you" : "Nothing right now"
    if (reconnect) {
      await push(inventory("A"), { ...feed("A"), id: latest("feed.get") })
      expect(needs()).toContain(clear)
      await push({ type: "connection", state: "offline" }, { type: "connection", state: "online" })
    }
    const before = reads("feed.get").length
    const original = latest("feed.get")
    if (order === "feed first") await push({ ...feed("A"), id: original })
    await push(inventory("A", "B"))
    const replace = reconnect || order === "feed first"
    if (replace) {
      await push({ ...feed("A", "B"), id: original })
      expect(needs()).toContain("Checking…")
    }
    await push({ ...feed("A"), id: latest("feed.get") })
    expect(needs()).toContain("Not everything could be checked")
    await push(feed("A", "B"))
    expect(needs()).toContain(clear)
    expect(reads("feed.get")).toHaveLength(before + Number(replace))
    close()
  }
})

it("does not count a generic check twice or require mail from calendar-only Outlook", async () => {
  const el = await open(undefined, new MockWork("empty"))
  const needs = () => el.querySelector('main section[aria-label="Needs you"]')!.textContent
  const latest = (type: string) => send.mock.calls.map(([m]) => m).filter(m => m.type === type).at(-1)
  const accounts = ["A", "B"].map(key => ({ key, account: key, status: "connected" }))
  const check = (key?: string) => ({ slug: "gmail", key, status: "ok", checked_at: Date.now() })
  const feed = { type: "feed", items: [], checks: [check()] }
  const outlook = { slug: "outlook", name: "Outlook", status: "connected", accounts: [{ key: "C", account: "C", status: "connected" }] }
  await push({ ...feed, id: latest("feed.get").id })
  await push({ ...gmail, id: latest("apps.list").id, apps: [{ ...gmail.apps[0], accounts }, outlook] })
  expect(needs()).toContain("Checking…")
  await push({ ...feed, id: latest("feed.get").id })
  expect(needs()).toContain("Not everything could be checked")
  const complete = { ...feed, checks: [check("A"), check("B")] }
  await push(complete)
  expect(needs()).toContain("Nothing right now")
  await push({ type: "features", types: ["mail.outlook.v1"] })
  expect(needs()).toContain("Not everything could be checked")
  await push({ ...feed, checks: [...complete.checks, { ...check("C"), slug: "outlook" }] })
  expect(needs()).toContain("Nothing right now")
})

it("bounds an unanswered read for a newly listed mailbox", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  try {
    const el = await open(undefined, new MockWork("empty"))
    const needs = () => el.querySelector('main section[aria-label="Needs you"]')!.textContent
    const latest = (type: string) => send.mock.calls.map(([m]) => m).filter(m => m.type === type).at(-1)
    const accounts = [{ key: "B", account: "B", status: "connected" }]
    await push({ ...latest("calendar.get"), type: "calendar", events: [], calendars: [], incomplete: [] })
    await push({ type: "feed", id: latest("feed.get").id, items: [] })
    await push({ ...gmail, id: latest("apps.list").id, apps: [{ ...gmail.apps[0], accounts }] })
    expect(needs()).toContain("Checking…")
    await act(async () => { await vi.advanceTimersByTimeAsync(16_000) })
    expect(needs()).toContain("Not everything could be checked")
    await push({ type: "feed", items: [], checks: [{ slug: "gmail", key: "B", status: "ok", checked_at: Date.now() }] })
    expect(needs()).toContain("Nothing right now")
  } finally { vi.useRealTimers() }
})

it("says nothing needs him only once everything was read and no card waits", async () => {
  const says = async (from: MockWork, ...messages: object[]) => {
    const text = (await open("needs", from, ...messages)).querySelector("main")!.textContent!
    close()
    return /Nothing needs you|No items to show/.test(text)
  }
  const none = new MockWork("empty"), loading = new MockWork("empty")
  loading.read = ((work) => () => work)({ ...none.read(), loading: true })
  expect(await says(loading, gmail, { type: "feed", items: [] })).toBe(false)
  expect(await says(none, gmail)).toBe(false)
  expect(await says(none, gmail, { type: "feed", items: [], partial: ["gmail"] })).toBe(false)
  expect(await says(source, gmail, { type: "feed", items: [] })).toBe(false)
  const pending = { type: "feed", items: [mail(1, { reply_expected: null })], mail: [{ ...mail(1), mail_kind: "person", matters: true, reply_expected: null }] }
  expect(await says(none, gmail, pending)).toBe(false)
  expect(await says(none, gmail, { type: "feed", items: [mail(1, { reply_expected: null })], mail: [] })).toBe(false)
  expect(await says(none, gmail, { type: "feed", items: [], mail: [{ ...mail(1), mail_kind: "person", matters: true, reply_expected: null }] })).toBe(true)
  expect(await says(none, gmail, { type: "feed", items: [] })).toBe(true)
  writeSnapshot({ v: 2, key: "preview", feed: { at: Date.now() - 60_000, items: [], partial: [] }, apps: { at: Date.now() - 60_000, items: gmail.apps as ConnectedApp[] } })
  expect(await says(none)).toBe(false)
  writeSnapshot({ v: 2, key: "preview", feed: { at: Date.now() - 60_000, items: [], partial: [] }, apps: { at: Date.now() - 60_000, items: gmail.apps as ConnectedApp[] } })
  const paused = await open("needs", loading, { type: "paused", paused: true })
  expect(paused.querySelector('main [data-slot="skeleton"]')).toBeNull()
  close()
  const nothingSaved = await open("needs", loading, { type: "paused", paused: true })
  expect(nothingSaved.querySelector('main [data-slot="skeleton"]')).toBeNull()
})

it("keeps the space its requests, work and to-dos took last time until the core is read, then fills it", async () => {
  const height = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) { return this.matches("[data-ask]") ? 84 : 0 })
  try {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 11, 23, 9) })
    const initial = new MockWork("live")
    const shown = initial.read(), feed = { type: "feed", items: [] }
    const before = await open(undefined, initial, gmail, feed)
    const listed = before.querySelectorAll('[aria-label$="to-dos with a due date"] li').length
    expect(listed).toBeGreaterThan(0)
    await vi.waitFor(() => expect(localStorage.getItem(ROOM_KEY)).not.toBeNull())
    const room = localStorage.getItem(ROOM_KEY)!
    expect(JSON.parse(room)).toMatchObject({ asks: shown.requests.map(() => 84), working: shown.threads.filter((t) => t.state === "running").length })
    for (const { title } of [...shown.requests, ...shown.threads, ...shown.issues]) expect(room).not.toContain(title)
    close()

    localStorage.setItem(ROOM_KEY, room)
    const work = new MockWork("live"), read = work.read.bind(work), reading = { ...new MockWork("empty").read(), loading: true }
    let loading = true
    work.read = () => loading ? reading : read()
    work.delay = 0
    const el = await open(undefined, work, gmail, feed)
    const spaces = (within: string) => el.querySelectorAll(within + ' [data-slot="skeleton"]').length
    expect([...el.querySelectorAll<HTMLElement>('section[aria-label="Needs you"] [role=status] > div')].map((row) => row.style.height)).toEqual(shown.requests.map(() => "84px"))
    expect(spaces('section[aria-label="Working on"]')).toBe(JSON.parse(room).working)
    expect(spaces('[aria-label$="to-dos with a due date"]')).toBe(listed)
    loading = false
    await act(async () => { await work.run({ type: "issue.create", title: "Someday" }) })
    expect(["Needs you", "Working on", "To do"].map((name) => spaces(`section[aria-label="${name}"]`))).toEqual([0, 0, 0])
    expect(el.querySelectorAll("main [data-ask]")).toHaveLength(shown.requests.length)
  } finally {
    vi.useRealTimers()
    height.mockRestore()
  }
})

it("puts nothing below what needs him until that is known, and after a moment says his bots' work is late instead of waiting", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  try {
    const loading = new MockWork("empty")
    loading.read = ((now) => () => now)({ ...loading.read(), loading: true })
    const offer = { type: "suggestions", suggestions: [{ id: "gmail.next:f9", kind: "offer", title: "Block Friday afternoon", at: Date.now(), mail_actions: [{ kind: "reminder", label: "Block it" }] }] }
    const text = (el: HTMLElement) => el.querySelector("main")!.textContent!
    const el = await open(undefined, loading, gmail, { type: "feed", items: [] }, offer)
    expect(text(el)).not.toMatch(/Block Friday afternoon|longer than usual/)
    await act(async () => { await vi.advanceTimersByTimeAsync(LATE_MS) })
    expect(text(el)).toContain("Block Friday afternoon")
    expect(text(el)).toContain("Your bots’ work is taking longer than usual to load")
    close()
    expect(text(await open(undefined, new MockWork("empty"), gmail, { type: "feed", items: [] }, offer))).toContain("Block Friday afternoon")
    close()
    const paused = await open(undefined, loading, gmail, { type: "paused", paused: true })
    await act(async () => { await vi.advanceTimersByTimeAsync(LATE_MS) })
    expect(text(paused)).toContain("Your bots’ work can’t load while Remy is paused")
    expect(text(paused)).not.toContain("longer than usual")
  } finally { vi.useRealTimers() }
})

it("keeps the line under a saved row's title empty until its words are here again", async () => {
  const el = await open(undefined, source, gmail, { type: "feed", items: [mail(1, { under: true }), mail(2)] })
  const lines = (id: string) => el.querySelectorAll(`[data-item="${id}"] p`).length
  expect(lines("f1")).toBe(lines("f2") + 1)
})

it("reads in one order with his day beside it, and shows each thing once", async () => {
  // The made-up to-do is due in an hour, so late at night it would be tomorrow's.
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 11, 23, 9) })
  try {
    const work = new MockWork("live")
    const [first] = mockCardOffers(Date.now()), card = { ...first, card: { ...first.card!, ends_at: Date.now() + 86_400_000 } }
    const names = (el: HTMLElement) => [...el.querySelectorAll(".day-work section[aria-label]")].map((s) => s.getAttribute("aria-label")).filter((name) => ["Needs you", "Coming up", "What Remy did"].includes(name!))
    const feed = { type: "feed", items: [] }
    const el = await open(undefined, work, gmail, feed, { type: "suggestions", suggestions: [card] })
    expect(names(el)).toEqual(["Needs you", "Coming up", "What Remy did"])
    const day = el.querySelector('aside[aria-label="Your day"]')!
    expect(el.querySelector(".day-work")!.nextElementSibling).toBe(day)
    for (const part of [".day-date", ".day-next", '[aria-label$="to-dos with a due date"]']) {
      expect(el.querySelectorAll(part)).toHaveLength(1)
      expect(day.querySelector(part)).not.toBeNull()
    }
    expect(day.querySelector(".day-gap")).toBeNull()
    close()
    expect(names(await open(undefined, work, gmail, feed, { type: "suggestions", suggestions: [] }))).toEqual(["Needs you", "What Remy did"])
  } finally { vi.useRealTimers() }
})

it("keeps his to-dos to five rows and says how many more there are", async () => {
  const work = new MockWork("empty")
  work.delay = 0
  for (let n = 0; n < 8; n++) await work.run({ type: "issue.create", title: "To-do " + n, patch: { due: new Date().setHours(23, 59, 59, 0) } })
  const el = await open(undefined, work)
  const list = el.querySelector('[aria-label="Next 5 of 8 to-dos with a due date"]')!
  expect(list.querySelectorAll("li")).toHaveLength(5)
  expect(list.closest("section")!.textContent).toContain("3 more")
  // Ticking one off keeps it there to take back, and the next one comes up.
  await act(async () => { list.querySelector<HTMLButtonElement>('[aria-label^="Complete"]')!.click(); await new Promise((r) => setTimeout(r, 10)) })
  const after = el.querySelector('[aria-label="Next 5 of 7 to-dos with a due date"]')!
  expect(after.querySelectorAll("li")).toHaveLength(6)
  expect(after.closest("section")!.textContent).toContain("2 more")
})

/** Lays the hours out `top` px below where the next event's line starts. */
const hoursAt = (top: () => number) => vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) { return new DOMRect(0, this.matches("[role=region][aria-label=Today]") ? top() : 0) })

it("keeps the hours where they are when the next event takes less room or none", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 11, 23, 14) })
  let top = 48
  const layout = hoursAt(() => top)
  try {
    const el = await open(undefined, new MockWork("empty"))
    const hours = el.querySelector('[role=region][aria-label="Today"]')!
    const from = top - hours.scrollTop
    for (top of [32, 6]) {
      await act(async () => { vi.setSystemTime(Date.now() + 16 * 60_000); window.dispatchEvent(new Event("focus")) })
      const passed = (Date.now() - new Date(2026, 11, 23, 14).getTime()) / 3_600_000 * 44
      expect(top - hours.scrollTop).toBeCloseTo(from - passed, 0)
    }
  } finally { layout.mockRestore(); vi.useRealTimers() }
})

it("follows now in the hours, except for a while after he scrolls them", async () => {
  const at = (hour: number, minute = 0) => new Date(2026, 11, 23, hour, minute)
  vi.useFakeTimers({ toFake: ["Date"], now: at(8) })
  const layout = hoursAt(() => 48)
  try {
    const el = await open(undefined, new MockWork("empty"))
    const hours = el.querySelector('[role=region][aria-label="Today"]')!
    const pass = (time: Date) => act(async () => { vi.setSystemTime(time); window.dispatchEvent(new Event("focus")) })
    expect(hours.scrollTop).toBe(25)
    await pass(at(16))
    expect(hours.scrollTop).toBe(377)
    act(() => { hours.dispatchEvent(new Event("wheel")); hours.scrollTop = 0 })
    await pass(at(16, 14))
    expect(hours.scrollTop).toBe(0)
    await pass(at(16, 30))
    expect(hours.scrollTop).toBe(399)
  } finally { layout.mockRestore(); vi.useRealTimers() }
})

it("keeps the hours where he scrolled them when the hour turns early in the morning, and at midnight", async () => {
  const at = (hour: number, minute = 0) => new Date(2026, 11, 23, hour, minute)
  vi.useFakeTimers({ toFake: ["Date"], now: at(3, 57) })
  const layout = hoursAt(() => 48)
  try {
    const el = await open(undefined, new MockWork("empty"))
    const hours = el.querySelector<HTMLElement>('[role=region][aria-label="Today"]')!, whole = hours.firstElementChild as HTMLElement
    const pass = (time: Date) => act(async () => { vi.setSystemTime(time); window.dispatchEvent(new Event("focus")) })
    const scroll = (top: number) => act(() => { hours.dispatchEvent(new Event("wheel")); hours.scrollTop = top })
    const seen = (label: string) => parseFloat([...hours.querySelectorAll("span")].find((s) => s.textContent === label)!.parentElement!.style.top) - hours.scrollTop
    scroll(33)
    const nine = seen("9 AM"), height = whole.style.height
    await pass(at(4, 1))
    expect(seen("9 AM")).toBe(nine)
    expect(whole.style.height).toBe(height)
    await pass(at(4, 30))
    expect(whole.style.height).toBe(`${19 * 44}px`)
    expect(hours.scrollTop).toBe(3)

    await pass(at(23, 57))
    scroll(400)
    const eleven = seen("11 PM")
    await pass(at(24, 2))
    expect(seen("11 PM")).toBe(eleven)
    expect(whole.style.height).toBe(`${24 * 44}px`)
    await pass(at(24, 30))
    expect(hours.scrollTop).toBe(3)
  } finally { layout.mockRestore(); vi.useRealTimers() }
})

it("keeps the hours at midnight going into and out of a day the clocks change", async () => {
  const zone = process.env.TZ
  process.env.TZ = "America/Los_Angeles"
  vi.useFakeTimers({ toFake: ["Date"] })
  try {
    for (const [month, date] of [[2, 7], [2, 8], [9, 31], [10, 1]]) {
      vi.setSystemTime(new Date(2026, month, date, 23, 57))
      const el = await open(undefined, new MockWork("empty"))
      const hours = el.querySelector<HTMLElement>('[role=region][aria-label="Today"]')!
      const seen = () => parseFloat([...hours.querySelectorAll("span")].find((s) => s.textContent === "3 PM")!.parentElement!.style.top) - hours.scrollTop
      act(() => { hours.dispatchEvent(new Event("wheel")); hours.scrollTop = 200 })
      const three = seen()
      await act(async () => { vi.setSystemTime(new Date(2026, month, date + 1, 0, 2)); window.dispatchEvent(new Event("focus")) })
      expect(seen(), `the night after ${month + 1}/${date}`).toBe(three)
    }
  } finally {
    vi.useRealTimers()
    if (zone === undefined) delete process.env.TZ
    else process.env.TZ = zone
  }
})

it("leaves an event out of the Next line only when the hours in view say what and when", () => {
  const start = new Date(2026, 11, 23).getTime(), at = (hour: number) => start + hour * 3_600_000
  const event = (id: string, from: number, to: number) => ({ id, calendar: "c", title: id, start: at(from), end: at(to) })
  const says = (now: number, ...events: ReturnType<typeof event>[]) => inHours(events[0], { agenda: [], calendar: { from: start, to: at(24), loading: false, calendars: [{ id: "c", name: "Work", color: "#000", shown: true }], events } } as unknown as Parameters<typeof inHours>[1], at(now))
  const lunch = event("lunch", 12, 13)
  expect(says(9, lunch)).toBe(true)
  expect(says(9, lunch, event("call", 12, 13))).toBe(true)
  expect(says(9, event("standup", 10, 10.5))).toBe(false)
  expect(says(8, event("dinner", 19, 21))).toBe(false)
  expect(says(9, lunch, event("b", 12, 13), event("c", 12, 13))).toBe(false)
  expect(says(23, event("late", 24.2, 25.2))).toBe(false)
  expect(says(21, event("night", 22, 30))).toBe(true)
  expect(says(21, event("just before midnight", 23.5, 30))).toBe(false)
  expect(says(0.2, event("just after midnight", -2, 0.5))).toBe(false)
  expect(inHours(undefined, { agenda: [], calendar: null }, at(9))).toBe(false)
})

it("lists in Today his to-dos due today or overdue, to tick off and take back", async () => {
  const work = new MockWork("empty"), now = new Date()
  work.delay = 0
  const due = (days: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, 23, 59, 59).getTime()
  for (const [title, days] of [["Water the plants", 0], ["Return the drill", -2], ["Order filters", 1]] as const) await work.run({ type: "issue.create", title, patch: { due: due(days) } })
  await work.run({ type: "issue.create", title: "Someday" })
  const el = await open(undefined, work)
  const list = () => el.querySelector('[aria-label$="to-dos with a due date"]')!
  const rows = () => [...list().querySelectorAll("li")].map((li) => li.querySelector('[aria-label*=", "]')!.getAttribute("aria-label"))
  expect(rows()).toEqual(["Return the drill, overdue", "Water the plants, due Today"])
  const tick = () => act(async () => { list().querySelector<HTMLButtonElement>('[aria-label="Complete Water the plants"]')!.click(); await new Promise((r) => setTimeout(r, 10)) })
  const state = () => work.read().issues.find((i) => i.title === "Water the plants")!.state
  await tick()
  expect(state()).toBe("done")
  expect(list().querySelector('[aria-label="Complete Water the plants"]')!.getAttribute("aria-pressed")).toBe("true")
  await tick()
  expect(state()).toBe("todo")
  await act(async () => { await work.run({ type: "issue.update", issue: work.read().issues.find((i) => i.title === "Water the plants")!.id, patch: { state: "canceled" } }); await new Promise((r) => setTimeout(r, 600)) })
  expect(rows()).toEqual(["Return the drill, overdue"])
})

it("lists a to-do for the whole day, one with a time and one from another app once each, and only one of his own rings", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 11, 23, 13) })
  try {
    const work = new MockWork("empty"), at = (day: number, hour: number) => new Date(2026, 11, day, hour).getTime()
    work.delay = 0
    const add = async (title: string, due?: number, remind?: number) => {
      const { id } = await work.run({ type: "issue.create", title, patch: { due } }) as { id: string }
      if (remind) await work.run({ type: "issue.remind", issue: id, at: remind })
    }
    await add("Pay rent", dueAt("2026-12-23", ""), at(23, 12))
    await add("Call the bank", at(23, 16), at(23, 15))
    await add("Pack", at(25, 9), at(23, 18))
    await add("Tidy the desk", dueAt("2026-12-23", ""))
    await add("Order filters", dueAt("2026-12-24", ""))
    const lists = [{ id: "l", name: "Home", source: "todoist", account: "", writable: true }]
    const tasks = [{ id: "a", list: "l", title: "Water the plants", due: at(23, 0), due_all_day: true, done: false }, { id: "b", list: "l", title: "Send the form", due: at(23, 17), done: false }]
    const read = work.read.bind(work), theirs = tasks.map((t) => task(t as Task, lists as TaskList[]))
    let seen = read(), joined = { ...seen, issues: [...seen.issues, ...theirs] }
    work.read = () => { if (read() !== seen) joined = { ...(seen = read()), issues: [...seen.issues, ...theirs] }; return joined }
    const el = await open(undefined, work, { type: "tasks", lists, tasks })
    const labels = (within: string) => [...el.querySelectorAll(within + " li")].map((li) => li.querySelector('[aria-label*=", "]')?.getAttribute("aria-label") ?? li.textContent)
    expect(labels('[aria-label$="to-dos with a due date"]')).toEqual(["Water the plants, due Today", "Call the bank, due 4:00 PM", "Send the form, due 5:00 PM", "Tidy the desk, due Today", "Pack, due Fri"])
    const due = el.querySelector('main section[aria-label="Needs you"]')!
    expect(due.textContent).toContain("Pay rent")
    expect(due.textContent).not.toMatch(/Call the bank|Water the plants|Send the form/)
    for (const title of ["Pay rent", "Water the plants", "Send the form"]) expect(el.querySelector("main")!.textContent!.split(title)).toHaveLength(2)
  } finally { vi.useRealTimers() }
})

it("opens precisely the Apple and Remy to-dos that Home counted with no date", async () => {
  const work = new MockWork("empty")
  work.delay = 0
  const core = async (title: string, patch = {}) => {
    const { id } = await work.run({ type: "issue.create", title, patch }) as { id: string }
    return "issue-" + id
  }
  const undated = await core("Refill the tea")
  const dated = await core("Pay the bill", { due: new Date().setHours(13, 0, 0, 0) })
  const done = await core("Wash the cups", { state: "done" })
  await core("Someone else's to-do", { assignee: "remy" })
  const lists: TaskList[] = [{ id: "apple", name: "Home", source: "mac", writable: true }]
  const tasks: Task[] = [
    { id: "apple-open", list: "apple", title: "Buy filters" },
    { id: "apple-dated", list: "apple", title: "Water the plants", due: 0 },
    { id: "apple-done", list: "apple", title: "Pick up the mail", done: true },
  ]
  const read = work.read.bind(work), theirs = tasks.map((t) => task(t, lists))
  let seen = read(), joined = { ...seen, issues: [...seen.issues, ...theirs] }
  work.read = () => { if (read() !== seen) joined = { ...(seen = read()), issues: [...seen.issues, ...theirs] }; return joined }
  const el = await open(undefined, work, { type: "tasks", part: "mac", lists, tasks })
  const press = (button: HTMLElement) => act(async () => { button.click() })
  const buttons = () => [...el.querySelectorAll<HTMLButtonElement>("main button")]
  const tabs = () => [...el.querySelectorAll<HTMLButtonElement>("main [role=tab]")]
  const selected = () => tabs().find((b) => b.getAttribute("aria-selected") === "true")?.textContent
  const ids = () => [...el.querySelectorAll('main [role=listbox] [role=option]')].map((r) => r.getAttribute("data-morph")).sort()
  await press(buttons().find((b) => b.textContent === "2 with no date")!)
  expect(selected()).toBe("No date2")
  expect(ids()).toEqual([undated, "issue-task:apple-open"].sort())
  await press(tabs().find((b) => b.textContent?.startsWith("Open"))!)
  expect(ids()).toEqual([undated, dated, "issue-task:apple-open", "issue-task:apple-dated"].sort())
  await press(tabs().find((b) => b.textContent?.startsWith("Done"))!)
  expect(ids()).toEqual([done, "issue-task:apple-done"].sort())
  await press(tabs().find((b) => b.textContent?.startsWith("No date"))!)
  await act(async () => { await work.run({ type: "issue.update", issue: undated.slice("issue-".length), patch: { due: 1 } }) })
  expect(ids()).toEqual(["issue-task:apple-open"])
})

it("puts a reminder above everything at its time, until he says done or snoozes it", async () => {
  const work = new MockWork("empty")
  work.delay = 0
  const make = async (title: string, at: number) => {
    const { id } = await work.run({ type: "issue.create", title }) as { id: string }
    await work.run({ type: "issue.remind", issue: id, at })
    return id
  }
  const now = Date.now(), MIN = 60_000
  const mom = await make("Call mom", now - 5 * MIN), soon = await make("Take the bread out", now + 400)
  await make("Next week", now + 7 * 24 * 60 * MIN)
  const el = await open(undefined, work)
  const due = () => [...el.querySelectorAll('main section[aria-label="Needs you"] [aria-label*=", reminder "]')].filter((row) => !row.closest("[inert]")).map((row) => row.querySelector(".text-body")!.textContent)
  const press = (label: string) => act(async () => { document.querySelector<HTMLElement>(`[aria-label="${label}"]`)!.click(); await new Promise((r) => setTimeout(r, 10)) })
  const of = (id: string) => work.read().issues.find((i) => i.id === id)!
  expect(due()).toEqual(["Call mom"])
  expect(el.querySelector("main")!.textContent).not.toContain("Next week")
  await act(async () => { await new Promise((r) => setTimeout(r, 600)) })
  expect(due()).toEqual(["Call mom", "Take the bread out"])
  const run = vi.spyOn(work, "run")
  await press("Snooze Call mom")
  await act(async () => { [...document.querySelectorAll<HTMLElement>("[cmdk-item]")].find((n) => n.textContent!.startsWith("In 1 hour"))!.click(); await new Promise((r) => setTimeout(r, 10)) })
  expect(run.mock.lastCall![0]).toMatchObject({ type: "issue.remind", issue: mom, was: now - 5 * MIN })
  expect(Math.abs(of(mom).remind_at! - now - 60 * MIN)).toBeLessThan(10_000)
  expect(due()).toEqual(["Take the bread out"])
  await press("Done: Take the bread out")
  expect(of(soon).state).toBe("done")
  expect(due()).toEqual([])
})

it("offers this evening only while it is still ahead", () => {
  const labels = (hour: number) => snoozes(new Date(2027, 2, 9, hour, 30).getTime()).map((s) => s.label)
  expect(labels(12)).toEqual(["In 10 minutes", "In 1 hour", "This evening", "Tomorrow morning"])
  expect(labels(17)).toEqual(["In 10 minutes", "In 1 hour", "Tomorrow morning"])
  expect(snoozes(new Date(2027, 2, 13, 20, 0).getTime()).at(-1)!.at).toBe(new Date(2027, 2, 14, 9, 0).getTime())
})

it("moves an outside to-do through Tasks, not the issue editor or its end-of-day projection", async () => {
  const work = new MockWork("empty")
  const lists = [{ id: "todoist:work", name: "Work", source: "todoist", writable: true }]
  const item = { id: "todoist:42", list: lists[0].id, title: "Order filters", due: new Date(2100, 2, 9).getTime(), due_all_day: true }
  const joined = { ...work.read(), issues: [task(item, lists)] }
  work.read = () => joined
  const el = await open("todos", work, { type: "tasks", lists, tasks: [item] })
  await act(async () => { [...el.querySelectorAll<HTMLElement>("main *")].find((n) => !n.children.length && n.textContent === item.title)!.click() })
  const due = () => document.querySelector<HTMLButtonElement>('section[aria-label="Due"] button')!
  await act(async () => { due().click() })
  await act(async () => { await vi.dynamicImportSettled() })
  const next = new Date(2100, 2, 12)
  await act(async () => { document.querySelector<HTMLButtonElement>(`[data-day="${next.toLocaleDateString("en-US")}"]`)!.click() })
  const changes = send.mock.calls.map(([m]) => m).filter((m) => m.type === "tasks.update")
  expect(changes.map((m) => m.task)).toEqual([{ id: item.id, list: item.list, due: next.getTime(), due_all_day: true }])
  await push({ type: "tasks", id: changes[0].id, lists, tasks: [{ ...item, due: next.getTime() }] })
  expect(due().textContent).toBe("Mar 12")
})

it("lets him set, move and take away a reminder on a to-do, only for a time to come", async () => {
  const work = new MockWork("empty")
  work.delay = 0
  const due = new Date(2100, 2, 9, 23, 59, 59).getTime()
  const { id } = await work.run({ type: "issue.create", title: "Water the plants", patch: { due } }) as { id: string }
  const el = await open("todos", work)
  const at = () => work.read().issues.find((i) => i.id === id)!.remind_at
  const press = (label: string) => act(async () => { [...document.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent)!.startsWith(label))!.click(); await new Promise((r) => setTimeout(r, 10)) })
  const field = (label: string) => document.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!
  const type = (label: string, value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(label), value)
    field(label).dispatchEvent(new Event("input", { bubbles: true }))
  })
  await act(async () => { [...el.querySelectorAll<HTMLElement>("main *")].find((n) => !n.children.length && n.textContent === "Water the plants")!.click() })
  await press("Remind me")
  expect([field("Reminder date").value, field("Reminder time").value]).toEqual(["2100-03-09", "09:00"])
  await press("Save")
  expect(at()).toBe(new Date(2100, 2, 9, 9, 0).getTime())
  expect(work.read().issues.find((i) => i.id === id)!.due).toBe(due)
  await press("Change reminder")
  await type("Reminder date", "2020-01-01")
  expect(document.body.textContent).toContain("That time has passed.")
  await press("Save")
  expect(at()).toBe(new Date(2100, 2, 9, 9, 0).getTime())
  await press("Remove reminder")
  expect(at()).toBeUndefined()
})

it("starts a reminder at a time still to come, and says when notifications are off", async () => {
  const work = new MockWork("empty")
  work.delay = 0
  const today = new Date().setHours(0, 1, 0, 0)
  const { id } = await work.run({ type: "issue.create", title: "Water the plants", patch: { due: today } }) as { id: string }
  const el = await open("todos", work, { type: "settings", settings: { appOnly: true, hotkey: "", apps: [], notifications_off: true } })
  const button = (label: string) => [...document.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent)!.startsWith(label))
  const press = (label: string) => act(async () => { button(label)!.click(); await new Promise((r) => setTimeout(r, 10)) })
  await act(async () => { [...el.querySelectorAll<HTMLElement>("main *")].find((n) => !n.children.length && n.textContent === "Water the plants")!.click() })
  expect(document.body.textContent).not.toContain("Notifications are off")
  await press("Remind me")
  expect(document.body.textContent).not.toContain("That time has passed.")
  await press("Save")
  expect(work.read().issues.find((i) => i.id === id)!.remind_at).toBeGreaterThan(Date.now())
  expect(document.body.textContent).toContain("Notifications are off for Remy.")
  await press("Turn on…")
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: "permission.request", app: "Notifications" }))
})

it("gives a new to-do the day and time its line ends with", async () => {
  const work = new MockWork("empty")
  work.delay = 0
  const el = await open("todos", work)
  await act(async () => { [...el.querySelectorAll("button")].find((b) => b.textContent!.trim() === "New to-do")!.click() })
  const input = el.querySelector<HTMLInputElement>('input[aria-label="New to-do"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Pay Greg back tomorrow at 5pm")
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
  await act(async () => { input.form!.requestSubmit(); await new Promise((r) => setTimeout(r, 10)) })
  const tomorrow = new Date()
  tomorrow.setDate(tomorrow.getDate() + 1)
  expect(work.read().issues.map(({ title, due }) => [title, due])).toEqual([["Pay Greg back", tomorrow.setHours(17, 0, 0, 0)]])
})

it("keeps the box for a new to-do in place until a press beside it has landed", async () => {
  const work = new MockWork("empty")
  work.delay = 0
  await work.run({ type: "issue.create", title: "Buy stamps" })
  const el = await open("todos", work)
  const add = [...el.querySelectorAll("button")].find((b) => b.textContent!.trim() === "New to-do")!
  const box = () => el.querySelector<HTMLInputElement>('input[aria-label="New to-do"]')
  const row = () => el.querySelector<HTMLElement>("[role=option]")!
  const pointer = (on: HTMLElement, type: string) => act(async () => { on.dispatchEvent(new Event(type, { bubbles: true })) })
  const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 10)) })
  await act(async () => { add.click() })
  box()!.focus()
  await pointer(add, "pointerdown")
  await act(async () => box()!.blur())
  await pointer(add, "pointerup")
  await act(async () => { add.click() })
  await settle()
  expect(document.activeElement).toBe(box())

  await pointer(row(), "pointerdown")
  await act(async () => box()!.blur())
  expect(box()).not.toBeNull()
  await pointer(row(), "pointerup")
  await act(async () => { row().click() })
  await settle()
  expect(document.querySelector("[role=dialog]")?.textContent).toContain("Buy stamps")
  expect(box()).toBeNull()
})

it("closes the empty box for a new to-do after a press of the other button, which may never end", async () => {
  const work = new MockWork("empty")
  const el = await open("todos", work)
  await act(async () => { [...el.querySelectorAll("button")].find((b) => b.textContent!.trim() === "New to-do")!.click() })
  const box = () => el.querySelector<HTMLInputElement>('input[aria-label="New to-do"]')
  box()!.focus()
  await act(async () => { el.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 2 })) })
  await act(async () => box()!.blur())
  expect(box()).toBeNull()
})

it("saves a to-do's date as its field first shows it, which is today", async () => {
  const work = new MockWork("empty")
  work.delay = 0
  const { id } = await work.run({ type: "issue.create", title: "Buy stamps" }) as { id: string }
  const el = await open("todos", work)
  const press = (label: string) => act(async () => { [...document.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent)!.startsWith(label))!.click(); await new Promise((r) => setTimeout(r, 10)) })
  await act(async () => { [...el.querySelectorAll<HTMLElement>("main *")].find((n) => !n.children.length && n.textContent === "Buy stamps")!.click() })
  await press("Add a date")
  await press("Save")
  expect(work.read().issues.find((i) => i.id === id)!.due).toBe(new Date().setHours(23, 59, 59, 0))
})

it("lets him give a to-do a day and a time, and take them off again", async () => {
  const work = new MockWork("empty")
  work.delay = 0
  const { id } = await work.run({ type: "issue.create", title: "Water the plants" }) as { id: string }
  const el = await open("todos", work)
  const due = () => work.read().issues.find((i) => i.id === id)!.due
  const press = (label: string) => act(async () => { [...document.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent)!.startsWith(label))!.click(); await new Promise((r) => setTimeout(r, 10)) })
  const type = (label: string, value: string) => act(async () => {
    const input = document.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value)
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
  await act(async () => { [...el.querySelectorAll<HTMLElement>("main *")].find((n) => !n.children.length && n.textContent === "Water the plants")!.click() })
  await press("Add a date")
  await type("Due date", "2027-03-09")
  await press("Save")
  expect(due()).toBe(new Date(2027, 2, 9, 23, 59, 59).getTime())
  await press("Change due date")
  await type("Due time, optional", "16:30")
  await press("Save")
  expect(due()).toBe(new Date(2027, 2, 9, 16, 30).getTime())
  // Left as he found it, Save writes nothing over a day that was changed somewhere else meanwhile.
  await press("Change due date")
  const moved = new Date(2027, 2, 11, 9, 0).getTime()
  await act(async () => { await work.run({ type: "issue.update", issue: id, patch: { due: moved } }) })
  await press("Save")
  expect(due()).toBe(moved)
  // A save that doesn't go through leaves what he typed, to try again.
  await press("Change due date")
  await type("Due date", "2027-03-20")
  const refused = vi.spyOn(work, "run").mockRejectedValueOnce(new Error("Remy is offline."))
  await press("Save")
  expect(due()).toBe(moved)
  expect(document.querySelector<HTMLInputElement>('[aria-label="Due date"]')!.value).toBe("2027-03-20")
  await press("Save")
  expect(due()).toBe(new Date(2027, 2, 20, 9, 0).getTime())
  refused.mockRestore()
  await press("Change due date")
  await press("Remove date")
  expect(due()).toBeUndefined()
})

it("shows what today's Remy asks a yes for at once, even while his bots' work is still being read", async () => {
  const loading = new MockWork("empty")
  loading.read = ((now) => () => now)({ ...loading.read(), loading: true })
  const el = await open(undefined, loading, gmail, { type: "confirm", id: "c1", kind: "send", prompt: "Send an email to Dana", expires_at: Date.now() + 60_000 })
  expect(el.querySelector("main")!.textContent).toContain("Send an email to Dana")
})
