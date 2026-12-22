// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { renderToStaticMarkup } from "react-dom/server"
import { afterEach, expect, it, vi } from "vitest"
import { MotionConfig } from "motion/react"
import { RemyClient, type RemyState } from "@/bridge/client"
import { TooltipProvider } from "@/components/ui/tooltip"
import { RemyProvider } from "@/state"
import { Shell } from "@/shell"
import { Home } from "./home"
import { HomeStream } from "./home-stream"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate

vi.mock("./settings", () => ({ SettingsView: () => null }))
vi.mock("./home-slots", () => ({ CodeHome: undefined, BotWork: undefined, BotApprovals: undefined }))
vi.mock("@/lib/dither", () => ({ useDither: () => false }))
vi.mock("@/components/details", () => ({ DetailHost: () => null }))

const now = new Date(2026, 11, 10, 14).getTime()
const at = now - 23 * 86_400_000
const event = { calendar: "work", id: "r", title: "Design review", start: now + 40 * 60_000, end: now + 60 * 60_000 }
const calendar = {
  calendars: [{ id: "work", name: "Work", source: "remy", shown: true, writable: true, color: "#4671cc" }],
  events: [event], from: now - 14 * 3_600_000, to: now + 10 * 3_600_000, loading: false, checkedAt: now, incomplete: [] as string[],
}
const waiting = { id: "old", title: "Missing access", at, app: "gmail", kind: "waiting" as const }
const reply = { id: "a", title: "Is this ready?", app: "gmail", at, kind: "reply" as const, draft: "Have a look at the latest version." }
const run = { id: "a", title: "Export PDF", app: "Slides", device: "Mac", state: "running" as const }

function show(state: Partial<RemyState> & { waitingOn?: {id: string; title: string; detail: string; item: string; at: number}[] } = {}, shell = false) {
  vi.useFakeTimers().setSystemTime(now)
  const client = new RemyClient({ send: vi.fn(), subscribe: () => () => {} })
  client.state = {
    ...client.state, connection: "online", apps: [{ slug: "gmail", name: "Gmail", status: "connected" }],
    loaded: { ...client.state.loaded, node: true, feed: true, apps: true, tasks: true }, calendar,
    tasks: { lists: [], tasks: [] }, ...state,
  }
  const el = document.createElement("div")
  el.innerHTML = renderToStaticMarkup(
    <RemyProvider client={client}>
      <MotionConfig reducedMotion="always">
        <TooltipProvider>{shell ? <Shell native={false} /> : <Home go={vi.fn()} />}</TooltipProvider>
      </MotionConfig>
    </RemyProvider>
  )
  return el
}

afterEach(() => vi.useRealTimers())

it("keeps focus out of covered controls and dismisses the compact sidebar on escape and navigation", () => {
  const match = window.matchMedia.bind(window)
  const media = vi.spyOn(window, "matchMedia").mockImplementation(query => match(query.replace(/max-width: (740|900)px/, "min-width: 0px")))
  const client = new RemyClient({ send: vi.fn(), subscribe: () => () => {} })
  client.state = { ...client.state, feed: [reply], loaded: { ...client.state.loaded, feed: true } }
  const el = document.createElement("div")
  document.body.append(el)
  const root = createRoot(el)
  const toggle = () => el.querySelector<HTMLButtonElement>("button[aria-label$=' sidebar'][aria-expanded]")!
  try {
    act(() => root.render(<RemyProvider client={client}><TooltipProvider><Shell native={false} /></TooltipProvider></RemyProvider>))
    act(() => toggle().click())
    expect(el.querySelector("main")!.hasAttribute("inert")).toBe(true)
    expect(document.activeElement).toBe(el.querySelector("nav [aria-current=page]"))
    act(() => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true })) })
    expect(document.activeElement?.closest("main")).toBeNull()
    act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })) })
    expect(document.activeElement).toBe(toggle())
    expect(el.querySelector("main")!.hasAttribute("inert")).toBe(false)
    act(() => toggle().click())
    act(() => el.querySelector<HTMLButtonElement>('nav [aria-label="Tasks"]')!.click())
    expect(el.querySelector("[data-shell=tasks] main:not([inert])")).not.toBeNull()
    expect(toggle().getAttribute("aria-expanded")).toBe("false")
  } finally {
    act(() => root.unmount())
    el.remove()
    client.dispose()
    media.mockRestore()
  }
})

it("asks a new Home to draft an item even when a previous Home already asked for the same ID", () => {
  const sent: { type: string; items?: string[] }[] = []
  let receive: (m: Parameters<Parameters<ConstructorParameters<typeof RemyClient>[0]["subscribe"]>[0]>[0]) => void = () => {}
  const client = new RemyClient({ send: (m) => sent.push(m), subscribe: (l) => { receive = l; return () => {} } })
  client.start()
  const el = document.createElement("div")
  document.body.append(el)
  const root = createRoot(el)
  const item = { ...reply, id: "shared", draft: undefined, reply_expected: true }
  const home = () => act(() => {
    receive({ type: "connection", state: "online" })
    receive({ type: "apps", apps: [{ slug: "gmail", name: "Gmail", status: "connected" }] })
    receive({ type: "feed", items: [item] })
  })
  const drafts = () => sent.filter(m => m.type === "feed.draft" && m.items?.includes("shared")).length
  try {
    act(() => root.render(<RemyProvider client={client}><TooltipProvider><HomeStream go={vi.fn()} needsConnect={false} limit={2} /></TooltipProvider></RemyProvider>))
    home()
    expect(drafts()).toBe(1)
    act(() => receive({ type: "snapshot.clear" }))
    home()
    expect(drafts()).toBe(2)
  } finally {
    act(() => root.unmount())
    el.remove()
    client.dispose()
  }
})

it.each(["apps", "feed"])("holds automatic drafts, bulk drafts and triage keys until %s is current", (part) => {
  const client = new RemyClient({ send: vi.fn(), subscribe: () => () => {} })
  const write = vi.spyOn(client, "write").mockResolvedValue(undefined)
  const item = { ...reply, id: `saved-${part}`, draft: undefined, reply_expected: true }
  client.state = {
    ...client.state, connection: "online", loaded: { ...client.state.loaded, feed: true, apps: true },
    stale: { [part]: at }, feed: [item],
  }
  const el = document.createElement("div")
  document.body.append(el)
  const root = createRoot(el)
  const render = () => act(() => root.render(
    <RemyProvider client={client}><TooltipProvider><HomeStream go={vi.fn()} needsConnect={false} limit={2} /></TooltipProvider></RemyProvider>
  ))
  const tryActions = () => act(() => {
    const row = el.querySelector<HTMLButtonElement>("[data-item] [data-morph]")!
    row.focus()
    row.dispatchEvent(new KeyboardEvent("keydown", { key: "e", bubbles: true }))
    window.dispatchEvent(new Event("remy:draft-all"))
  })
  try {
    render()
    tryActions()
    expect(write).not.toHaveBeenCalled()
    client.state = { ...client.state, stale: {} }
    render()
    tryActions()
    expect(write.mock.calls.map(([message]) => message)).toEqual([
      { type: "feed.draft", items: [item.id] },
      { type: "feed.act", item: item.id, action: "done" },
      { type: "feed.draft", items: [item.id], explicit: true },
    ])
  } finally {
    act(() => root.unmount())
    el.remove()
    client.dispose()
  }
})

it("names the next commitment without promising free time or projecting a stale day", () => {
  expect(show().querySelector(".day-gap")?.textContent).toContain("min until Design review")
  for (const state of [{ stale: { calendar: at } }, { errors: { "load-calendar": "Timed out" } }, { calendar: { ...calendar, loading: true } }, { calendar: { ...calendar, checkedAt: undefined } }, { calendar: { ...calendar, incomplete: ["Google Calendar"] } }]) {
    expect(show(state).querySelector(".day-gap")).toBeNull()
  }
})

it("hides empty work and decisions and offers a real retry for missing calendar data", () => {
  const el = show({ errors: { "load-calendar": "Timed out" } })
  expect(el.querySelector('[aria-label="Needs you"], [aria-label="Ready"], [aria-label="Working on"], [aria-label="To do"]')).toBeNull()
  expect(el.querySelector('button[aria-label="Retry calendar"]')).not.toBeNull()
})

it("keeps first-day actions out of an existing draft", () => {
  expect(show().querySelector('[aria-label="Try Remy"] button')?.textContent).toContain("What's due this week?")
  expect(show({ composerDraft: "Unsent" }).querySelector('[aria-label="Try Remy"]')).toBeNull()
  expect(show({ appOnly: true }).querySelector('[aria-label="Try Remy"]')).toBeNull()
})

it("does not treat a failed app check as an empty inbox", () => {
  const el = show({ partial: ["gmail"], stale: { feed: now - 5 * 60_000 } })
  expect(el.textContent).toContain("Couldn’t check Gmail")
  expect(el.textContent).toContain("Last updated 5 min ago")
  expect(el.querySelector('button[aria-label="Retry feed"]')).not.toBeNull()
  expect(el.textContent).not.toContain("All clear")
})

it("leaves a saved section's failed refresh to its saved-Home line and keeps account checks", () => {
  expect(show({ stale: { feed: now - 5 * 60_000 }, errors: { "load-feed": "No answer" } }).querySelector('button[aria-label="Retry feed"]')).toBeNull()
  const account = { key: "a".repeat(64), account: "Personal", status: "connected" as const }
  const el = show({
    stale: { calendar: now - 5 * 60_000 }, apps: [{ slug: "googlecalendar", name: "Google Calendar", status: "connected", accounts: [account] }],
    checks: [{ slug: "googlecalendar", key: account.key, channel: "calendar", checked_at: now, status: "failed" }],
  })
  expect(el.textContent).toContain("Google Calendar · Personal · Couldn’t check")
  expect(el.querySelector('button[aria-label="Retry calendar"]')).not.toBeNull()
})

it("keeps drafts, active jobs, finished results and tracked chains in one reading order", () => {
  const el = show({
    feed: [reply, waiting], features: ["run.review"],
    runs: [run, { ...run, id: "b", title: "Receipt", state: "done", changes: [{ app: "Files", text: "Saved receipt.pdf" }] }],
    waitingOn: [{ id: "chain", item: "old", title: "Missing access", detail: "Support · Check case status", at }],
  })
  expect([...el.querySelectorAll(".day-decisions h2")].map(h => h.textContent)).toEqual(["Needs you", "Working on", "Ready", "Waiting on"])
  expect(el.querySelector('[aria-label="Needs you"]')?.textContent).toContain(reply.draft)
  expect(el.querySelector('[aria-label="Working on"]')?.textContent).toContain("Stop")
  expect(el.querySelector('[aria-label="Working on"]')?.textContent).not.toContain("Receipt")
  expect(el.querySelector('[aria-label="Ready"]')?.textContent).toContain("Saved receipt.pdf")
  expect(el.textContent?.match(/Missing access/g)).toHaveLength(1)
  expect(el.querySelector('[aria-label="Waiting on"]')?.textContent).toContain("Check case status")
})

it("keeps project destinations and lists reachable, counting decisions, not updates or waiting", () => {
  const el = show({ feed: [reply, waiting, { ...reply, id: "news", bundle: true }, { ...reply, id: "deck", kind: "promised" }] }, true)
  const buttons = [...el.querySelectorAll('nav[aria-label="Sections"] button')]
  expect(buttons.map(b => b.getAttribute("aria-label"))).toEqual(["Home", "Chat", "Code", "Notes & Memory", "Calendar", "Bots", "Contacts", "Tasks", "Inbox", "Activity", "Devices", "Settings"])
  expect(buttons.filter(b => b.hasAttribute("data-decisions")).map(b => b.getAttribute("data-decisions"))).toEqual(["1"])
})

it("starts one sign-in when a first-day Connect chip in the Stream is double-clicked", () => {
  const sent: { type: string; id?: string; slug?: string }[] = []
  let receive: (m: Parameters<Parameters<ConstructorParameters<typeof RemyClient>[0]["subscribe"]>[0]>[0]) => void = () => {}
  const client = new RemyClient({ send: (m) => sent.push(m), subscribe: (l) => { receive = l; return () => {} } })
  client.start()
  const el = document.createElement("div")
  document.body.append(el)
  const root = createRoot(el)
  try {
    act(() => {
      receive({ type: "connection", state: "online" })
      receive({ type: "apps", id: sent.filter(m => m.type === "apps.list").at(-1)!.id, apps: [] } as never)
    })
    act(() => root.render(<RemyProvider client={client}><TooltipProvider><HomeStream go={vi.fn()} needsConnect limit={2} /></TooltipProvider></RemyProvider>))
    const chip = [...el.querySelectorAll<HTMLButtonElement>(".day-decisions button")].find(b => b.textContent === "Slack")!
    act(() => { chip.click(); chip.click(); chip.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })) })
    expect(sent.filter(m => m.type === "apps.connect").map(m => m.slug)).toEqual(["slack"])
  } finally {
    act(() => root.unmount())
    el.remove()
    client.dispose()
  }
})

it("lists each email once, also after Needs you is opened up", () => {
  const feed = Array.from({ length: 6 }, (_, i) => ({ id: `m${i}`, app: "gmail", kind: "reply" as const, title: `Question ${i}`, at: at - i, reply_expected: true, draft: "Yes." }))
  const client = new RemyClient({ send: vi.fn(), subscribe: () => () => {} })
  client.state = { ...client.state, connection: "online", apps: [{ slug: "gmail", name: "Gmail", status: "connected" }], loaded: { ...client.state.loaded, feed: true, apps: true },
    feed, mail: feed.map((item) => ({ ...item, mail_kind: "person" as const, matters: true })) }
  const el = document.createElement("div")
  document.body.append(el)
  const root = createRoot(el)
  act(() => root.render(<RemyProvider client={client}><MotionConfig reducedMotion="always"><TooltipProvider><HomeStream go={vi.fn()} needsConnect={false} limit={2} /></TooltipProvider></MotionConfig></RemyProvider>))
  const ids = () => [...el.querySelectorAll("[data-item]")].map((row) => row.getAttribute("data-item")!).sort()
  expect(ids()).toEqual(feed.map(({ id }) => id))
  act(() => [...el.querySelectorAll("button")].find((button) => button.textContent?.includes("Show 4 more"))!.click())
  expect(ids()).toEqual(feed.map(({ id }) => id))
  act(() => root.unmount())
  el.remove()
})

it("says what was asked in Slack and where, never by an id", () => {
  const mention = { id: "slack:C1:1", app: "slack", kind: "mention" as const, from: { name: "Nina" }, title: "#offsite", snippet: "@you do we have a headcount yet?", at, draft: "Twelve." }
  const el = show({ feed: [mention, { ...mention, id: "slack:D1:1", title: "Direct message", snippet: "Got a minute?" }] })
  expect(el.textContent).toContain("Ninain #offsite")
  expect(el.textContent).toContain("@you do we have a headcount yet?")
  expect(el.textContent).toContain("NinaDirect message")
  expect(el.textContent).toContain("Got a minute?")
})
