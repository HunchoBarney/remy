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
const summary = "The west entrance closes Thursday for painting; use the east entrance."
const update: Inbound = { type: "feed", items: [], updates: [summary] }
const connected: Inbound = { type: "apps", apps: [{ slug: "gmail", name: "Gmail", status: "connected" }] }
let unmount: () => void
afterEach(() => { unmount(); vi.useRealTimers(); localStorage.clear() })

function mount(full = false) {
  const sent: Outbound[] = []
  let receive: (message: Inbound) => void
  const client = new RemyClient({ send: (m) => sent.push(m), subscribe: (f) => { receive = f; return () => {} } })
  client.start()
  const push = (m: Inbound) => act(() => receive(m))
  const el = document.createElement("div")
  document.body.append(el)
  const root = createRoot(el)
  unmount = () => { act(() => root.unmount()); el.remove(); client.dispose() }
  push({ type: "settings", settings: { account_key: "one", epoch: "first", apps: [], hotkey: "" } })
  push({ type: "connection", state: "online" })
  push(connected)
  act(() => root.render(<RemyProvider client={client}><TooltipProvider><NeedsYou full={full} cards={!full} /></TooltipProvider></RemyProvider>))
  return { client, push, el, sent }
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

it("drops updates on a legacy or empty feed, disconnect or account change", () => {
  const { push, el } = mount()
  for (const next of [
    { type: "feed", items: [] },
    { type: "feed", items: [], updates: [] },
    { type: "feed" },
    { type: "settings", settings: { account_key: "two", epoch: "first", apps: [], hotkey: "" } },
    { type: "settings", settings: { epoch: "next", apps: [], hotkey: "" } },
    { type: "connection", state: "offline" },
  ] satisfies Inbound[]) {
    push(connected)
    push(update)
    expect(el.textContent).toContain(summary)
    push(next)
    expect(el.textContent).not.toContain(summary)
  }
})

it.each([true, false])("keeps Gmail updates cleared across unlink (late feed first: %s)", (first) => {
  const { client, push, el, sent } = mount()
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
  expect(el.textContent).not.toContain(summary)
  push(update)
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
