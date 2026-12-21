import { expect, it } from "vitest"
import { RemyClient } from "./client"
import type { ConnectedApp, Inbound, Outbound } from "./types"

const gmail: ConnectedApp = { slug: "gmail", name: "Gmail", status: "connected", account: "First", accounts: [
  { key: "connection-0", account: "First", status: "connected" }, { key: "connection-1", account: "Remaining", status: "connected" },
] }
const outlook: ConnectedApp = { slug: "outlook", name: "Outlook", status: "connected" }
const rows = ["gmail", "gmail", "outlook"].map((app, i) => ({
  id: `${app}:${"abc"[i].repeat(64)}:message`, connection_key: `connection-${i}`, app, at: 1, title: `Subject ${i}`,
  name: `Contact ${i}`, handle: `sender${i}@example.test`, kind: "waiting" as const,
}))
const threads = rows.map(({ id, title, at }) => ({ id: `case-${id}`, title, item: id, at, detail: title }))

function setup() {
  let push: (message: Inbound) => void = () => {}
  const sent: Outbound[] = []
  const client = new RemyClient({ send: message => sent.push(message), subscribe: fn => { push = fn; return () => {} } })
  client.start()
  push({ type: "connection", state: "online" })
  push({ type: "features", types: ["bots.v1"] })
  push({ type: "apps", apps: [gmail, outlook] })
  const feed = () => ({
    type: "feed" as const, id: sent.filter(m => m.type === "feed.get").at(-1)!.id, items: rows,
    contacts: rows, waitingOn: threads, botRevision: 1,
  })
  push(feed())
  const visible = (start: number) => {
    expect(client.state.waitingOn).toEqual(threads.slice(start))
    expect(client.contacts.snapshot().work).toEqual(rows.slice(start))
    expect(client.state.feed).toEqual(rows.slice(start))
  }
  visible(0)
  return { push, sent, client, feed, visible }
}

it("drops disconnected subjects and contacts before a failed refresh, including pending details, feeds and bot replies", async () => {
  const { push, sent, client, feed, visible } = setup()
  const pending = client.bots()
  const request = sent.at(-1)!.id
  client.setReplyDraft(rows[0].id, "Private edit")
  client.loadFeedDetail(rows[0].id)
  const detail = sent.at(-1)!.id
  client.refreshFeed()
  const late = feed()
  push({ type: "apps", apps: [outlook] })
  push({ type: "apps", id: sent.filter(m => m.type === "apps.list").at(-1)!.id, apps: [outlook] })
  visible(2)
  expect(client.state.replyEdits).toEqual({})
  push({ type: "error", id: detail, error: "That item has gone; refresh the feed." })
  expect(client.state.unavailableFeedDetails).toEqual({})
  push(late)
  push({ type: "bots", id: request, revision: 2, tracking: true, bots: [], history: [], waitingOn: threads })
  await pending
  client.refreshFeed()
  push({ type: "error", id: feed().id, error: "Refresh failed" })
  visible(2)
  client.dispose()
})

it("retires just one Gmail mailbox and blocks delayed rows for it, including after a failed refresh", () => {
  const { push, client, feed, visible } = setup()
  client.refreshFeed()
  push({ type: "apps", removed: { slug: "gmail", mailKey: "a".repeat(64) } })
  visible(1)
  const remaining = { ...gmail, account: "Remaining", accounts: [gmail.accounts![1]] }
  push({ type: "apps", apps: [remaining, outlook], removed: { slug: "gmail", key: "connection-0" } })
  visible(1)
  push(feed())
  visible(1)
  client.refreshFeed()
  push({ type: "error", id: feed().id, error: "No response" })
  push({ ...feed(), id: undefined })
  visible(1)
  client.dispose()
})

it("retires a mailbox whose removal was confirmed while this Home was offline, including after a failed refresh", () => {
  const { push, sent, feed, visible } = setup()
  push({ type: "connection", state: "offline" } as Inbound)
  push({ type: "connection", state: "online" })
  const load = sent.filter(m => m.type === "apps.list").at(-1)!.id
  const remaining = { ...gmail, account: "Remaining", accounts: [gmail.accounts![1]] }
  push({ type: "apps", id: load, apps: [remaining, outlook], removals: [{ slug: "gmail", key: "connection-0" }] })
  visible(1)
  push({ type: "error", id: feed().id, error: "Couldn't check Gmail. Try again." })
  visible(1)
})

it("hides a removed mailbox it can't name with its app's unnamed people and threads until a fresh feed, keeping named mailboxes", () => {
  const { push, client, feed, visible } = setup()
  const unnamed = { ...rows[0], id: `gmail:${"d".repeat(64)}:message`, connection_key: undefined, name: "Unnamed" }
  const thread = { id: `case-${unnamed.id}`, title: unnamed.title, item: unnamed.id, at: 1, detail: unnamed.title }
  client.refreshFeed()
  push({ ...feed(), contacts: [...rows, unnamed], waitingOn: [...threads, thread], botRevision: 2 })
  expect(client.contacts.snapshot().work).toEqual([...rows, unnamed])
  push({ type: "apps", apps: [gmail, outlook], removed: { slug: "gmail", key: "connection-9" } })
  visible(0)
  expect(client.state.apps.map(app => app.slug)).toEqual(["gmail", "outlook"])
  push({ type: "error", id: feed().id, error: "No response" })
  visible(0)
  client.refreshFeed()
  push({ ...feed(), botRevision: 3 })
  visible(0)
  client.dispose()
})

it("keeps the remaining mailbox when a launch replays an old removal receipt it can't name, including after a failed refresh", () => {
  const { push, sent, client, feed, visible } = setup()
  const remaining = { ...gmail, account: "Remaining", accounts: [gmail.accounts![1]] }
  client.loadApps()
  const load = sent.filter(m => m.type === "apps.list").at(-1)!.id
  push({ type: "apps", id: load, apps: [remaining, outlook], removals: [{ slug: "gmail", key: "connection-old" }, { slug: "gmail", key: "connection-0" }] })
  visible(1)
  push({ type: "error", id: feed().id, error: "Couldn't check Gmail. Try again." })
  visible(1)
  client.dispose()
})

it("keeps hiding a mailbox that left the list without its own receipt when a launch replays an unnamed one", () => {
  const { push, sent, client, feed, visible } = setup()
  const remaining = { ...gmail, account: "Remaining", accounts: [gmail.accounts![1]] }
  client.loadApps()
  const load = sent.filter(m => m.type === "apps.list").at(-1)!.id
  push({ type: "apps", id: load, apps: [remaining, outlook], removals: [{ slug: "gmail", key: "connection-old" }] })
  visible(1)
  push({ type: "error", id: feed().id, error: "Couldn't check Gmail. Try again." })
  visible(1)
  client.dispose()
})

it("applies confirmed retirement without an inventory response or successful refresh", () => {
  const { push, client, feed, visible } = setup()
  client.refreshFeed()
  const retired = { type: "apps" as const, removed: { slug: "gmail" } }
  push(retired as unknown as Inbound)
  expect(client.state.apps).toEqual([outlook])
  visible(2)
  push({ type: "error", id: feed().id, error: "No response" })
  client.refreshFeed()
  push(feed())
  visible(2)
  client.dispose()
})

it("does not let a pre-unlink inventory response enable an old feed after confirmed retirement", () => {
  const { push, sent, client, feed, visible } = setup()
  client.loadApps()
  const pending = sent.at(-1)!.id
  push({ type: "apps", removed: { slug: "gmail" } } as unknown as Inbound)
  push({ type: "apps", id: pending, apps: [gmail, outlook] })
  client.refreshFeed()
  push(feed())
  visible(2)
  expect(client.state.apps).toEqual([outlook])
  client.dispose()
})

it("keeps a removed mailbox out of the mail list, and only that one, when an older answer lands after a fresh one", () => {
  const { push, client, feed } = setup()
  const mail = [...rows, ...["d", "e"].map((letter, i) => ({ ...rows[0], id: `gmail:${letter.repeat(64)}:message`, connection_key: `mail-only-${i}` }))]
    .map(row => ({ ...row, kind: "reply" as const, mail_kind: "person" as const, matters: true }))
  const shown = () => client.state.mail?.map(({ id }) => id)
  const left = mail.filter(({ connection_key }) => connection_key !== "mail-only-0")
  const only = { ...gmail, accounts: [...gmail.accounts!, { key: "mail-only-0", account: "Gone", status: "connected" as const }, { key: "mail-only-1", account: "Kept", status: "connected" as const }] }
  push({ type: "apps", apps: [only, outlook] })
  client.refreshFeed()
  push({ ...feed(), mail } as Inbound)
  expect(shown()).toEqual(mail.map(({ id }) => id))
  push({ type: "apps", apps: [{ ...only, accounts: only.accounts.filter(({ key }) => key !== "mail-only-0") }, outlook], removed: { slug: "gmail", key: "mail-only-0" } })
  expect(shown()).toEqual(left.map(({ id }) => id))
  client.refreshFeed()
  push({ ...feed(), mail: left } as Inbound)
  push({ ...feed(), id: undefined, mail } as Inbound)
  expect(shown()).toEqual(left.map(({ id }) => id))
  client.dispose()
})
