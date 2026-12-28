// @vitest-environment happy-dom
import { act, cloneElement, type ReactElement } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"
import { RemyClient, type RemyState } from "@/bridge/client"
import { ANSWER_MS, FEED_LATE_MS, FEED_RETRIES_MS } from "@/bridge/client-state"
import { homeKey, SNAPSHOT_KEY, writeSnapshot } from "@/bridge/snapshot"
import type { ConnectedApp, Inbound } from "@/bridge/types"
import { RemyProvider } from "@/state"
import { AppConnections, BrokenApps, stoppedConnections } from "./connection-notice"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate

const personal = { key: "14a558e1", status: "connected" as const, account: "personal@example.test" }
const work = { key: "b4aab3cb", status: "needs_auth" as const, account: "work@example.test" }
const other = { key: "c7310771", status: "error" as const, account: "community@example.test" }
const app = { slug: "gmail", name: "Gmail", status: "connected" as const, accounts: [personal, work, other] }
const settings = <AppConnections />
const buttons = (text: string, root: ParentNode = document) => [...root.querySelectorAll("button")].filter((b) => b.textContent === text)
const dialog = () => document.querySelector<HTMLElement>('[role="alertdialog"]')
const click = (button: HTMLButtonElement) => act(() => button.click())

let unmount: () => void
afterEach(() => unmount?.())

function mount(node: ReactElement, state: Partial<RemyState> = {}) {
  const send = vi.fn()
  const removeAccount = vi.fn()
  const hideNotice = vi.fn()
  const client = new RemyClient({ send, subscribe: () => () => {} })
  Object.assign(client, { removeAccount, hideNotice })
  const el = document.createElement("div")
  document.body.append(el)
  const root = createRoot(el)
  unmount = () => { act(() => root.unmount()); el.remove() }
  const update = (patch: Partial<RemyState>) => {
    client.state = { ...client.state, ...patch }
    act(() => root.render(<RemyProvider client={client}>{cloneElement(node)}</RemyProvider>))
  }
  update({
    connection: "online", loaded: { ...client.state.loaded, apps: true },
    settings: {} as RemyState["settings"], apps: [app], removing: [], hiddenNotices: [], connectingApps: {}, checks: [],
    ...state,
  })
  return { el, send, update, removeAccount, hideNotice, client }
}

function mountInventory(apps: ConnectedApp[], { replyToList = false } = {}) {
  let receive: (message: Inbound) => void = () => {}
  const send = vi.fn()
  const client = new RemyClient({ send, subscribe(listener) { receive = listener; return () => {} } })
  const push = (message: Inbound) => act(() => receive(message))
  const el = document.body.appendChild(document.createElement("div"))
  const root = createRoot(el)
  unmount = () => { act(() => root.unmount()); client.dispose(); el.remove() }
  client.start()
  push({ type: "connection", state: "online" })
  const last = (type: string) => send.mock.calls.filter(([message]) => message.type === type).at(-1)![0]
  push({ type: "apps", ...(replyToList && { id: last("apps.list").id }), apps })
  send.mockClear()
  act(() => root.render(<RemyProvider client={client}><AppConnections uses={() => <span>Permissions</span>} /></RemyProvider>))
  const row = (n: number) => el.children[n].textContent
  return { client, el, push, send, row, last }
}

describe("Managing one connection", () => {
  it("keeps a feed error separate from each mailbox's read result", () => {
    const second = { ...work, status: personal.status }
    const slack = { slug: "slack", name: "Slack", status: personal.status, accounts: [{ ...other, status: personal.status }] }
    const { client, push, send, row } = mountInventory([{ ...app, accounts: [personal, second] }, slack])
    act(() => client.refreshFeed(true))
    const request = send.mock.calls.find(([message]) => message.type === "feed.get")![0]
    const checked_at = Date.now() - 60_000
    const error = "Couldn't check Gmail. Try again."
    push({ type: "error", id: request.id, error, checks: [
      { slug: "gmail", key: personal.key, checked_at, status: "ok" },
      { slug: "gmail", key: second.key, checked_at, status: "failed" },
    ] })
    expect(client.state.errors["load-feed"]).toBe(error)
    expect(row(0)).toContain("Last mail read")
    expect(row(0)).not.toContain("Check failed")
    expect(row(1)).toContain("Check failed")
    expect(row(1)).not.toContain("Last mail read")
    expect(row(2)).toContain("Feed read not verified")
    expect(row(2)).not.toContain("Check failed")
  })

  it("keeps mail read history with its account through partial reads and sign-out", () => {
    const second = { ...work, status: personal.status }
    const { el, push, send, row } = mountInventory([{ ...app, accounts: [personal, second] }])
    expect(row(0)).toContain("Reading and sending not verified")
    expect(send).not.toHaveBeenCalled()
    const checked_at = Date.now() - 60_000
    const ok = { slug: "gmail", checked_at, status: "ok" as const }
    push({ type: "feed", items: [], checks: [ok, { ...ok, key: personal.key }] })
    expect(row(0)).toContain(`Gmail${personal.account} · Connected`)
    expect(row(0)).toContain("Last mail read")
    expect(row(0)).toContain("Sending not verified")
    expect(row(1)).not.toContain("Last mail read")
    expect(row(1)).toContain("Reading and sending not verified")
    push({ type: "feed", items: [], partial: ["gmail"], checks: [
      { ...ok, key: personal.key, status: "partial", checked_at: Date.now() }, { ...ok, key: second.key },
    ] })
    expect(row(0)).toMatch(/Check incomplete.*Last mail read/)
    expect(row(1)).not.toContain("Check incomplete")
    push({ type: "apps", apps: [{ ...app, accounts: [personal, work] }] })
    expect(row(1)).toContain(`${work.account} · Signed out`)
    expect(row(1)).not.toContain("Last mail read")
    click(buttons("Reconnect", el)[0])
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: "apps.connect", slug: "gmail" }))
  })

  it("distinguishes calendar reads from invitations and edits, even with Manage", () => {
    const account = "bartholomew.fitzgerald@northwind-industries-holdings.example.com"
    const calendar = { slug: "googlecalendar", name: "Google Calendar", status: personal.status, accounts: [{ ...personal, account }] }
    const at = Date.now() - 60_000
    const check = { slug: calendar.slug, key: personal.key, status: "ok" as const, checked_at: at, last_success: at, channel: "calendar" as const }
    const { el, update } = mount(<AppConnections uses={() => <span>Permissions</span>} />, {
      apps: [calendar], checks: [{ ...check, channel: "feed" }, { ...check, key: work.key }],
    })
    expect(el.textContent).toContain("Calendar reads and changes not verified")
    update({ checks: [check] })
    expect(el.textContent).toContain(`Google Calendar${account}`)
    expect(el.textContent).toContain("Last calendar read")
    expect(el.textContent).toContain("Changes not verified")
    click(buttons("Manage", el)[0])
    expect(document.querySelector('[data-slot="popover-content"]')?.textContent).toContain("Permissions")
    update({ stale: { apps: at } })
    expect(el.textContent).not.toContain("Connected")
    expect(el.textContent).not.toContain("Last calendar read")
  })

  it("does not promote an unsupported app or a missing check to a working account", () => {
    const unsupported = { ...app, name: "Notion", slug: "notion", accounts: [{ ...personal, account: "王秀英" }] }
    const { el, update } = mount(settings, { apps: [unsupported] })
    expect(el.textContent).toContain("No read check available")
    const check = { slug: "gmail", key: personal.key, channel: "feed" as const, checked_at: Date.now(), status: "unchecked" as const }
    update({ apps: [app], checks: [check] })
    expect(el.textContent).toContain("Reading and sending not verified")
    update({ checks: [{ ...check, status: "ok", last_success: NaN }] })
    expect(el.textContent).not.toMatch(/Invalid Date|Last mail read/)
  })

  it("shows supported Gmail actions without lending one inbox's read result to another", () => {
    const second = { ...work, status: personal.status }
    const { el, push, send } = mountInventory([{ ...app, accounts: [personal, second] }])
    const [first, next] = buttons("Manage", el)
    const checked_at = Date.now() - 60_000
    const ok = { slug: "gmail", checked_at, status: "ok" as const }
    const actions = () => document.querySelector('[aria-label="Actions in Home"]')?.textContent
    click(first)
    expect(actions()).toContain("Read mailNot checked for this account")
    expect(actions()).toContain("Draft and send repliesNot verified for this account")
    expect(send).not.toHaveBeenCalled()
    push({ type: "feed", items: [], checks: [ok, { ...ok, key: personal.key }] })
    expect(actions()).toContain("Last successful read")
    click(first)
    click(next)
    expect(actions()).toContain("App read checked, not this account")
    expect(actions()).not.toContain("Last successful read")
    click(next)
    click(first)
    push({ type: "feed", items: [], partial: ["gmail"], checks: [
      { ...ok, key: personal.key, status: "partial" },
    ] })
    expect(actions()).toContain("Latest read incomplete")
    expect(actions()).toContain("Last successful read")
    expect(actions()).toContain("Check again from Mail")
    click(first)
    click(next)
    expect(actions()).toContain("Not checked for this account")
    expect(actions()).not.toContain("Last successful read")
    push({ type: "apps", apps: [{ ...app, accounts: [personal] }] })
    expect(actions()).toBeUndefined()
    expect(el.textContent).not.toContain(second.account)
  })

  it.each([
    ["slack", "Slack", "Read mentions"],
    ["linear", "Linear", "Find assigned issues"],
    ["github", "GitHub", "Find review requests"],
  ])("marks a keyed %s sign-in refresh as an app check", (slug, name, action) => {
    const { el, update } = mount(<AppConnections uses={() => null} />, {
      apps: [{ slug, name, status: personal.status, accounts: [personal] }],
      connectingApps: { [slug]: { id: "sign-in", key: personal.key, phase: "reading" } },
    })
    click(buttons("Manage", el)[0])
    const actions = () => document.querySelector('[aria-label="Actions in Home"]')?.textContent
    expect(actions()).toContain(`${action}Checking app…`)
    expect(actions()).not.toContain("Checking this account")
    update({ connectingApps: {}, checks: [{ slug, channel: "feed", status: "ok", checked_at: Date.now() }] })
    expect(actions()).toContain("App read checked, not this account")
    expect(actions()).not.toContain("Last successful read")
  })

  it.each([
    ["slack", "Slack"],
    ["linear", "Linear"],
    ["github", "GitHub"],
  ])("shows an online %s refresh timeout instead of an old app success", (slug, name) => {
    const gmail = { ...app, accounts: [{ ...work, status: personal.status }] }
    const { client, el, push, send } = mountInventory([gmail, { slug, name, status: personal.status, accounts: [personal] }])
    act(() => client.refreshFeed(true))
    const request = send.mock.calls.filter(([message]) => message.type === "feed.get").at(-1)![0]
    const check = { slug, checked_at: Date.now(), status: "ok" as const }
    push({ type: "feed", id: request.id, items: [], checks: [check] })
    click(buttons("Manage", el)[1])
    const actions = () => document.querySelector('[aria-label="Actions in Home"]')?.textContent
    expect(actions()).toContain("App read checked, not this account")

    vi.useFakeTimers()
    try {
      act(() => client.refreshFeed(true))
      act(() => { vi.advanceTimersByTime(ANSWER_MS) })
    } finally {
      vi.useRealTimers()
    }
    expect(client.state.connection).toBe("online")
    expect(client.state.errors["load-feed"]).toContain("didn't answer in time")
    expect(client.state.checks).toContainEqual({ ...check, channel: "feed", last_success: check.checked_at })
    expect(actions()).toContain("Check result unavailable")
    expect(actions()).not.toMatch(/App read checked|(?:App|Latest) read failed|Last successful read/)
  })

  it("shows a current Slack read in a mixed feed error, but not after a later error without checks", () => {
    const gmail = { ...app, accounts: [{ ...work, status: personal.status }] }
    const slack = { slug: "slack", name: "Slack", status: personal.status, accounts: [personal] }
    const { client, el, push, send } = mountInventory([gmail, slack])
    const request = () => send.mock.calls.filter(([message]) => message.type === "feed.get").at(-1)![0]
    const [gmailManage, slackManage] = buttons("Manage", el)
    const actions = () => document.querySelector('[aria-label="Actions in Home"]')?.textContent
    act(() => client.refreshFeed(true))
    const error = "Couldn't check Gmail. Try again."
    const checked_at = Date.now()
    const check = { slug: "slack", checked_at, status: "ok" as const }
    push({ type: "error", id: request().id, error, checks: [
      { slug: "gmail", key: work.key, checked_at, status: "failed" }, check,
    ] })
    expect(client.state.errors["load-feed"]).toBe(error)
    click(gmailManage)
    expect(actions()).toContain("Latest read failed")
    click(gmailManage)
    click(slackManage)
    expect(actions()).toContain("App read checked, not this account")
    expect(actions()).not.toMatch(/Check result unavailable|Last successful read/)

    act(() => client.refreshFeed(true))
    push({ type: "error", id: request().id, error: "Couldn't check the feed. Try again." })
    expect(client.state.checks).toContainEqual({ ...check, channel: "feed", last_success: checked_at })
    expect(actions()).toContain("Check result unavailable")
    expect(actions()).not.toMatch(/App read checked|(?:App|Latest) read failed|Last successful read/)
  })

  it.each(["live", "restored"])("uses only this source's explicit result in a mixed error with a %s feed", (feed) => {
    const second = { ...work, status: personal.status }
    const slack = { slug: "slack", name: "Slack", status: personal.status, accounts: [{ ...other, status: personal.status }] }
    const apps = [{ ...app, accounts: [personal, second] }, slack]
    const at = Date.now() - 60_000
    const history = [
      { slug: "gmail", key: second.key, status: "ok" as const, checked_at: at },
      { slug: "slack", status: "ok" as const, checked_at: at },
    ]
    vi.useFakeTimers()
    try {
      if (feed === "restored") writeSnapshot({
        v: 3, key: homeKey()!, apps: { at, items: apps },
        feed: { at, items: [], partial: [], checks: history.map(check => ({ ...check, channel: "feed", last_success: at })) },
      })
      const { client, el, push, last } = mountInventory(apps, { replyToList: true })
      const refresh = () => {
        act(() => client.refreshFeed(true))
        return last("feed.get").id
      }
      const actions = () => document.querySelector('[aria-label="Actions in Home"]')?.textContent
      const [gmail, sibling, slackManage] = buttons("Manage", el)
      expect(client.state.stale.apps).toBeUndefined()
      const savedAt = feed === "restored" ? at : undefined
      expect(client.state.stale.feed).toBe(savedAt)
      if (feed === "live") push({ type: "feed", id: refresh(), items: [], checks: history })
      click(slackManage)
      expect(actions()).toContain(feed === "restored" ? "Waiting for a fresh check" : "App read checked, not this account")

      const gmailCheck = { slug: "gmail", key: personal.key, checked_at: Date.now() }
      const slackCheck = { slug: "slack", checked_at: Date.now() }
      push({ type: "error", id: refresh(), error: "Couldn't check Gmail.", checks: [
        { ...gmailCheck, status: "failed" }, { ...slackCheck, status: "ok" },
      ] })
      expect(client.state.stale.feed).toBe(savedAt)
      expect(actions()).toContain("App read checked, not this account")
      expect(actions()).not.toMatch(/Waiting for a fresh check|Check result unavailable|Last successful read/)
      click(slackManage)
      click(gmail)
      expect(actions()).toContain("Latest read failed")

      push({ type: "error", id: refresh(), error: "Couldn't check Slack.", checks: [
        { ...gmailCheck, status: "ok" }, { ...slackCheck, status: "failed" },
      ] })
      expect(client.state.stale.feed).toBe(savedAt)
      expect(actions()).toContain("Last successful read")
      expect(actions()).not.toMatch(/Waiting for a fresh check|Check result unavailable|Latest read failed|App read checked/)
      click(gmail)
      click(sibling)
      expect(actions()).toContain("Check result unavailable")
      expect(actions()).toContain("Last successful read")
      expect(actions()).not.toMatch(/Latest read failed|App read checked/)
      click(sibling)
      click(slackManage)
      expect(actions()).toContain("App read failed")
      expect(actions()).not.toMatch(/Latest read failed|Last successful read/)

      click(slackManage)
      click(gmail)
      push({ type: "error", id: refresh(), error: "Couldn't check the feed." })
      expect(client.state.checks).toContainEqual({ ...gmailCheck, channel: "feed", status: "ok", last_success: gmailCheck.checked_at })
      expect(actions()).toContain("Check result unavailable")
      expect(actions()).toContain("Last successful read")

      push({ type: "feed", id: refresh(), items: [], checks: [{ ...gmailCheck, status: "ok" }, { ...slackCheck, status: "ok" }] })
      expect(client.state.stale.feed).toBeUndefined()
      expect(client.state.errors["load-feed"]).toBeUndefined()
      expect(client.state.stale.apps).toBeDefined()
      push({ type: "apps", id: last("apps.list").id, apps })
      expect(client.state.stale.apps).toBeUndefined()
      expect(actions()).toContain("Last successful read")
      expect(actions()).not.toMatch(/Waiting for a fresh check|Check result unavailable/)
    } finally {
      localStorage.removeItem(SNAPSHOT_KEY)
      vi.useRealTimers()
    }
  })

  it("ends a timed-out keyed Gmail sign-in check and recovers on the scheduled retry", () => {
    const second = { ...work, status: personal.status }
    vi.useFakeTimers()
    try {
      const { client, el, push, last } = mountInventory([{ ...app, accounts: [personal] }], { replyToList: true })
      const actions = () => document.querySelector('[aria-label="Actions in Home"]')?.textContent
      act(() => client.connectApp("gmail", true))
      push({ type: "apps.connect", id: last("apps.connect").id, url: "https://example.test/connect", connection_key: second.key })
      push({ type: "ok", id: last("open").id })
      act(() => client.checkConnections())
      push({ type: "apps", id: last("apps.list").id, apps: [{ ...app, accounts: [personal, second] }] })
      const attempt = client.state.connectingApps.gmail
      expect(attempt).toMatchObject({ phase: "reading", key: second.key })

      const [sibling, gmail] = buttons("Manage", el)
      click(sibling)
      expect(actions()).not.toContain("Checking this account")
      click(sibling)
      click(gmail)
      expect(actions()).toContain("Checking this account…")
      const first = last("feed.get").id
      push({ type: "feed", id: first, items: [], reading: ["gmail"] })
      expect(client.state.connectingApps.gmail).toBe(attempt)
      expect(actions()).toContain("Checking this account…")

      act(() => { vi.advanceTimersByTime(FEED_LATE_MS) })
      const followUp = last("feed.get").id
      expect(followUp).not.toBe(first)
      expect(client.state.stale.apps).toBeUndefined()
      expect(client.state.errors["load-apps"]).toBeUndefined()
      expect(client.state.connectingApps.gmail).toBe(attempt)
      expect(actions()).toContain("Checking this account…")
      act(() => { vi.advanceTimersByTime(ANSWER_MS) })
      expect(client.state.connection).toBe("online")
      expect(client.state.connectingApps.gmail).toBe(attempt)
      expect(client.state.reading).toContain("gmail")
      expect(client.state.errors["load-feed"]).toContain("didn't answer in time")
      expect(actions()).toContain("Check result unavailable")
      expect(actions()).not.toMatch(/Checking this account|Checking app|Latest read failed|Last successful read/)

      act(() => { vi.advanceTimersByTime(FEED_RETRIES_MS[0]) })
      const retry = last("feed.get").id
      expect(retry).not.toBe(followUp)
      expect(actions()).toContain("Check result unavailable")
      push({ type: "feed", id: retry, items: [], checks: [
        { slug: "gmail", key: second.key, checked_at: Date.now(), status: "ok" },
      ] })
      expect(client.state.connectingApps.gmail).toBeUndefined()
      expect(client.state.reading).not.toContain("gmail")
      expect(client.state.errors["load-feed"]).toBeUndefined()
      expect(actions()).toContain("Last successful read")
      expect(actions()).not.toMatch(/Checking this account|Check result unavailable/)
    } finally {
      localStorage.removeItem(SNAPSHOT_KEY)
      vi.useRealTimers()
    }
  })

  it.each([
    ["slack", "Slack"],
    ["linear", "Linear"],
    ["github", "GitHub"],
  ])("stops showing a timed-out %s follow-up as checking, then recovers on retry", (slug, name) => {
    const gmail = { ...app, accounts: [{ ...work, status: personal.status }] }
    const { client, el, push, send } = mountInventory([gmail, { slug, name, status: personal.status, accounts: [personal] }])
    const request = () => send.mock.calls.filter(([message]) => message.type === "feed.get").at(-1)![0]
    const actions = () => document.querySelector('[aria-label="Actions in Home"]')?.textContent
    act(() => client.refreshFeed(true))
    const check = { slug, checked_at: Date.now(), status: "ok" as const }
    push({ type: "feed", id: request().id, items: [], checks: [check] })
    click(buttons("Manage", el)[1])
    expect(actions()).toContain("App read checked, not this account")

    vi.useFakeTimers()
    try {
      act(() => client.refreshFeed(true))
      const slow = request().id
      push({ type: "feed", id: slow, items: [], reading: [slug] })
      expect(actions()).toContain("Checking app…")

      act(() => { vi.advanceTimersByTime(FEED_LATE_MS) })
      const followUp = request().id
      expect(followUp).not.toBe(slow)
      expect(actions()).toContain("Checking app…")
      act(() => { vi.advanceTimersByTime(ANSWER_MS) })
      expect(client.state.connection).toBe("online")
      expect(client.state.reading).toContain(slug)
      expect(client.state.checks).toContainEqual({ ...check, channel: "feed", last_success: check.checked_at })
      expect(client.state.errors["load-feed"]).toContain("didn't answer in time")
      expect(actions()).toContain("Check result unavailable")
      expect(actions()).not.toMatch(/Checking app|App read checked|(?:App|Latest) read failed|Last successful read/)

      act(() => { vi.advanceTimersByTime(FEED_RETRIES_MS[0]) })
      const retry = request().id
      expect(retry).not.toBe(followUp)
      const recovered = { ...check, checked_at: Date.now() }
      push({ type: "feed", id: retry, items: [], checks: [recovered] })
      expect(client.state.errors["load-feed"]).toBeUndefined()
      expect(client.state.reading).not.toContain(slug)
      expect(client.state.checks).toContainEqual({ ...recovered, channel: "feed", last_success: recovered.checked_at })
      expect(actions()).toContain("App read checked, not this account")
      expect(actions()).not.toMatch(/Checking app|Check result unavailable|Last successful read/)
    } finally {
      vi.useRealTimers()
    }
  })

  it("keeps a successful list-only Calendar check separate from reading events or making changes", () => {
    const slug = "googlecalendar"
    const at = Date.now() - 60_000
    const { el, update } = mount(<AppConnections uses={() => null} />, {
      apps: [{ slug, name: "Google Calendar", status: personal.status, accounts: [personal] }],
      calendar: {
        from: at, to: at + 86_400_000, checkedAt: at, loading: false, events: [],
        calendars: [{ id: "work", name: "Work", source: slug, color: "#125de6", writable: true, shown: false }],
      },
    })
    click(buttons("Manage", el)[0])
    const actions = () => document.querySelector('[aria-label="Actions in Home"]')?.textContent
    expect(actions()).toContain("Not checked for this account")
    update({ checks: [{ slug, key: personal.key, channel: "calendar", status: "ok", checked_at: at, last_success: at }] })
    expect(actions()).toContain("Read calendar eventsEvent reads not verified")
    expect(actions()).toContain("Last successful calendar check")
    expect(actions()).not.toContain("Last successful read")
    expect(actions()).not.toContain("Not checked for this account")
    expect(actions()).toContain("Change events on writable calendarsNot verified for this account")
  })

  it("keeps pending, saved and read-only connections distinct", () => {
    const outlook = { slug: "outlook", name: "Outlook", status: personal.status, accounts: [{ key: personal.key, status: personal.status }] }
    const at = Date.now() - 60_000
    const check = { slug: "outlook", key: personal.key, status: "ok" as const, checked_at: at, last_success: at, channel: "feed" as const }
    const { el, update, send } = mount(<AppConnections uses={() => null} />, {
      apps: [outlook], features: ["mail.outlook.v1"], featuresCurrent: true, checks: [check], reading: ["outlook"],
    })
    click(buttons("Manage", el)[0])
    const actions = () => document.querySelector('[aria-label="Actions in Home"]')?.textContent
    expect(actions()).toContain("Checking app…")
    expect(actions()).toContain("Last successful read")
    expect(actions()).toContain("Reply in Outlook")
    expect(actions()).not.toMatch(/send|draft/i)
    update({ reading: [], stale: { feed: at } })
    expect(actions()).toContain("Waiting for a fresh check")
    expect(actions()).toContain("Last successful read")
    update({ stale: { apps: at } })
    expect(actions()).toContain("Read status unavailable")
    expect(actions()).not.toContain("Last successful read")
    update({ stale: {}, featuresCurrent: false })
    expect(actions()).toContain("Outlook Mail action details aren’t available.")
    expect(actions()).not.toContain("Last successful read")
    expect(send).not.toHaveBeenCalled()
  })

  it("shows an unconfirmed removal without offering Remove or Reconnect again", () => {
    const pending = { ...personal, removal: "unconfirmed" as const }
    const { el } = mount(settings, { apps: [{ ...app, accounts: [pending, { ...work, status: "connected" as const }] }] })
    expect(el.textContent).toMatch(/personal@example\.test.*Removal not confirmed/)
    expect(buttons("Remove", el).find(b => b.getAttribute("aria-label")?.includes("personal"))?.disabled).toBe(true)
    expect(buttons("Reconnect", el)).toHaveLength(0)
    expect(buttons("Remove", el).find(b => b.getAttribute("aria-label")?.includes("work"))?.disabled).toBe(false)
  })

  it("allows a lone Outlook connection but not an unlabeled choice among grants", () => {
    const first = { key: personal.key, status: personal.status }
    const outlook = { slug: "outlook", name: "Outlook", status: personal.status, accounts: [first] }
    const { el, update, removeAccount } = mount(settings, { apps: [outlook] })
    click(buttons("Remove", el)[0])
    expect(dialog()?.textContent).toContain("Outlook")
    const confirm = buttons("Remove", dialog()!)[0]
    update({ apps: [{ ...outlook, accounts: [first, { ...first, key: work.key }] }] })
    expect(dialog()).toBeNull()
    click(confirm)
    expect(buttons("Remove", el).filter(button => !button.disabled)).toHaveLength(0)
    expect(removeAccount).not.toHaveBeenCalled()
    update({ apps: [outlook] })
    click(buttons("Remove", el)[0])
    click(buttons("Remove", dialog()!)[0])
    expect(removeAccount.mock.calls).toEqual([["outlook", first.key]])
  })

  it("only enables the unique named account, regardless of status or position", () => {
    const apps = [{ ...app, accounts: [work, personal, { ...other, account: work.account }] }]
    const { el, update, removeAccount } = mount(settings, { apps })
    const enabled = buttons("Remove", el).filter(button => !button.disabled)
    expect(enabled.map(button => button.getAttribute("aria-label"))).toEqual([`Remove Gmail (${personal.account})`])
    update({ apps: [{ ...app, accounts: [work, { ...other, account: ` ${work.account.toUpperCase()} ` }, { ...personal, account: "  " }] }] })
    expect(buttons("Remove", el).filter(button => !button.disabled)).toHaveLength(0)
    expect(removeAccount).not.toHaveBeenCalled()
  })

  it("keeps Hide but not Remove on ambiguous notices, even after hiding a sibling", () => {
    const apps = [{ ...app, accounts: [work, { ...other, account: work.account }] }]
    const { el, update, hideNotice } = mount(<BrokenApps />, { apps })
    expect(buttons("Remove", el)).toHaveLength(0)
    click(buttons("Hide", el)[0])
    expect(hideNotice.mock.calls).toEqual([[work.key]])
    update({ hiddenNotices: [work.key] })
    expect(buttons("Hide", el)).toHaveLength(1)
    expect(buttons("Remove", el)).toHaveLength(0)
  })

  it("rechecks identity at confirmation even before a refreshed inventory renders", () => {
    const { el, client, removeAccount } = mount(settings)
    click(buttons("Remove", el)[0])
    client.state = { ...client.state, apps: [{ ...app, accounts: [{ ...personal, account: "replacement@example.test" }] }] }
    click(buttons("Remove", dialog()!)[0])
    expect(removeAccount).not.toHaveBeenCalled()
  })

  it("asks about exactly the selected account, starts on Cancel and allows Escape", () => {
    const { el, removeAccount, send } = mount(settings)
    expect(buttons("Remove", el)).toHaveLength(3)
    expect(buttons("Reconnect", el)).toHaveLength(2)
    click(buttons("Remove", el)[1])
    expect(dialog()?.textContent).toContain(work.account)
    expect(dialog()?.textContent).toContain("Gmail")
    expect(dialog()?.textContent).not.toContain(personal.account)
    expect(document.activeElement).toBe(buttons("Cancel")[0])
    act(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })))
    expect(dialog()).toBeNull()
    expect(removeAccount).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: "apps.disconnect" }))
  })

  it("sends one confirmed key even on a double click and keeps a pending row until inventory changes", () => {
    const { el, update, removeAccount } = mount(<BrokenApps />)
    expect(buttons("Remove", el)).toHaveLength(2)
    click(buttons("Remove", el)[0])
    const confirm = buttons("Remove", dialog()!)[0]
    act(() => { confirm.click(); confirm.click() })
    expect(removeAccount.mock.calls).toEqual([["gmail", work.key]])
    update({ removing: [work.key] })
    expect(buttons("Removing…", el)[0].disabled).toBe(true)
    expect(el.textContent).toContain(work.account)
    update({ removing: [], errors: { [`remove-${work.key}`]: "Removal not confirmed." } })
    expect(el.textContent).toContain("Removal not confirmed.")
    update({ apps: [{ ...app, accounts: [personal, other] }] })
    expect(el.textContent).not.toContain(work.account)
    expect(el.textContent).toContain(other.account)
  })

  it("does not retarget an open confirmation to a refreshed sibling or act on an offline inventory", () => {
    const { el, update, removeAccount } = mount(settings)
    click(buttons("Remove", el)[0])
    expect(dialog()?.textContent).toContain(personal.account)
    update({ apps: [{ ...app, accounts: [work, other] }] })
    expect(dialog()).toBeNull()
    click(buttons("Remove", el)[0])
    update({ connection: "offline" })
    expect(buttons("Remove").every((button) => button.disabled)).toBe(true)
    expect(removeAccount).not.toHaveBeenCalled()
  })

  it("only removes an active account after confirmation, not while the saved inventory is stale", () => {
    const { el, update, removeAccount } = mount(settings, { stale: { apps: 42 } })
    expect(buttons("Remove", el)[0].disabled).toBe(true)
    update({ stale: {} })
    click(buttons("Remove", el)[0])
    click(buttons("Cancel", dialog()!)[0])
    expect(removeAccount).not.toHaveBeenCalled()
    click(buttons("Remove", el)[0])
    click(buttons("Remove", dialog()!)[0])
    expect(removeAccount.mock.calls).toEqual([["gmail", personal.key]])
  })

  it("hides only the chosen key, not a same-label sibling or its Settings row", () => {
    const same = { ...other, account: work.account }
    const apps = [{ ...app, accounts: [personal, work, same] }]
    const { el, update, hideNotice } = mount(<BrokenApps />, { apps })
    expect(buttons("Hide", el)).toHaveLength(2)
    click(buttons("Hide", el)[0])
    expect(hideNotice.mock.calls).toEqual([[work.key]])
    update({ hiddenNotices: [work.key] })
    expect(buttons("Hide", el)).toHaveLength(1)
    expect(stoppedConnections(apps, [work.key]).map((row) => row.key)).toEqual([other.key])
    unmount()
    const list = mount(settings, { apps, hiddenNotices: [work.key] })
    expect(buttons("Remove", list.el)).toHaveLength(3)
  })

  it("never revives a deleted or reconnected account from legacy lost data", () => {
    const stale = { ...app, lost: [{ account: work.account }] }
    expect(stoppedConnections([{ ...stale, accounts: [personal] }])).toEqual([])
    expect(stoppedConnections([{ ...stale, accounts: [{ ...work, status: "connected" }] }])).toEqual([])
    expect(stoppedConnections([{ ...stale, accounts: [] }])).toEqual([])
  })

  it("keeps superseded connections manageable but doesn't warn about a named account that works again", () => {
    const active = { ...personal, account: work.account }
    const apps = [{ ...app, accounts: [active, work, other], lost: [{ account: other.account }] }]
    expect(stoppedConnections(apps).map((row) => row.key)).toEqual([other.key])
    const { el } = mount(settings, { apps })
    expect(buttons("Remove", el)).toHaveLength(3)
    expect(buttons("Remove", el)[0].getAttribute("aria-label")).not.toBe(buttons("Remove", el)[1].getAttribute("aria-label"))
  })

  it("never offers a slug-wide disconnect for legacy inventory", () => {
    const apps: ConnectedApp[] = [
      { name: "Gmail", slug: "gmail", status: "connected", account: personal.account },
      { name: "Discord", slug: "discord", status: "needs_auth" },
    ]
    const { el, send } = mount(settings, { apps })
    expect(buttons("Disconnect", el)).toHaveLength(0)
    expect(buttons("Remove", el)).toHaveLength(0)
    click(buttons("Reconnect", el)[0])
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: "apps.connect", slug: "discord" }))
  })

  it("lets an older server's notice be hidden for this session without passing an account label", () => {
    const apps: ConnectedApp[] = [{ name: "Gmail", slug: "gmail", status: "connected", lost: [work, other].map(({ account }) => ({ account })) }]
    const { el, hideNotice } = mount(<BrokenApps />, { apps })
    expect(buttons("Remove", el)).toHaveLength(0)
    click(buttons("Hide", el)[0])
    const id = hideNotice.mock.calls[0][0]
    expect(id).not.toContain(work.account)
    expect(stoppedConnections(apps, [id]).map((row) => row.account)).toEqual([other.account])
  })

  it("won't reopen sign-in while waiting for the browser or warn while offline", () => {
    const attempt = { id: "request", started: Date.now() }
    const { el, update } = mount(<BrokenApps />, { connectingApps: { gmail: { ...attempt, phase: "opening" } } })
    expect(buttons("Reconnect", el)[0].disabled).toBe(true)
    update({ connectingApps: { gmail: { ...attempt, phase: "browser" } } })
    expect(buttons("Reconnect", el)[0].disabled).toBe(true)
    update({ connectingApps: { gmail: { ...attempt, phase: "unverified" } } })
    expect(buttons("Reconnect", el)[0].disabled).toBe(false)
    update({ connection: "offline" })
    expect(el.textContent).toBe("")
  })

  it("says a check failed for an app that is checked as a whole", () => {
    const slack = { slug: "slack", name: "Slack", status: "connected" as const, accounts: [{ ...personal, account: "Acme" }] }
    const check = { slug: "slack", channel: "feed" as const, status: "failed" as const, checked_at: Date.now() }
    expect(mount(settings, { apps: [slack], checks: [check] }).el.textContent).toContain("Acme · Connected · Check failed")
  })

  it("drops only the empty state when another connection row is shown beside the inventory", () => {
    const { el, update } = mount(<AppConnections others />, { apps: [] })
    expect(el.textContent).toBe("")
    update({ connection: "offline" })
    expect(el.textContent).toContain("Offline")
    update({ connection: "online", errors: { "load-apps": "Couldn't load accounts." } })
    expect(el.textContent).toContain("Couldn't load accounts.")
    update({ errors: {}, apps: [app] })
    expect(el.textContent).toContain("personal@example.test")
    unmount()
    expect(mount(settings, { apps: [] }).el.textContent).toContain("No apps yet")
  })

  it("retries a failed cold inventory rather than showing skeletons or an empty list", () => {
    const { el, send } = mount(settings, {
      apps: [], loaded: { apps: false } as RemyState["loaded"], settings: null, errors: { "load-apps": "Couldn't load accounts." },
    })
    expect(el.textContent).toContain("Couldn't load accounts.")
    expect(el.textContent).not.toContain("No apps yet")
    expect(el.querySelector('[data-slot="skeleton"]')).toBeNull()
    click(buttons("Retry", el)[0])
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: "apps.list" }))
  })
})
