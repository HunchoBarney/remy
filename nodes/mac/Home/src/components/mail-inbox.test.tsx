// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { FeedItem, Inbound, Outbound, Suggestion } from "@/bridge/types"
import { openDetail, useDetail } from "@/lib/detail"
import { applyCard, cardRef, saveApplied } from "@/lib/card-apply"
import { RemyProvider } from "@/state"
import { TooltipProvider } from "@/components/ui/tooltip"
import { DetailHost } from "./details"
import { NeedsYou } from "./needs-you"
import { appliedLine } from "./typed-card"
import { Proactive } from "./proactive"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate
vi.mock("@number-flow/react", () => ({ default: ({ value }: { value: number }) => <span>{value}</span> }))

const pending: FeedItem = { id: "gmail:pending", kind: "reply", app: "gmail", title: "Flight itinerary", at: Date.now(), reply_expected: null }
const offer = (id: string): Suggestion => ({
  id: `gmail.next:${id}`, title: `Offer ${id}`, kind: "offer", at: Date.now(), mail_actions: [],
  source: [{ app: "gmail", at: Date.now(), from: { name: "Demo" }, text: "Ticket confirmation" }],
})
function Detail() {
  const detail = useDetail()
  return <output>{detail?.id}</output>
}
let clean: () => void
afterEach(() => { clean(); openDetail(null); localStorage.clear() })
function mount(items: FeedItem[], suggestions: Suggestion[] = [], full = false) {
  const sent: Outbound[] = []
  let receive!: (message: Inbound) => void
  const client = new RemyClient({ send: (message) => {
    sent.push(message)
    if (message.type === "feed.review") queueMicrotask(() => receive({ type: "feed.review", id: message.id, review: { ticket: crypto.randomUUID(), from: "me@example.test", to: ["dana@example.test"], messages: [{ id: "q1", from: "dana@example.test", at: 1, sent: false, text: "Lunch?" }] } }))
  }, subscribe: (f) => { receive = f; return () => {} } })
  client.start()
  const push = (m: Inbound) => act(() => receive(m))
  push({ type: "connection", state: "online" })
  push({ type: "features", types: ["gmail.review.v1"] })
  push({ type: "feed", items })
  push({ type: "suggestions", suggestions, used: suggestions.length })
  const el = document.createElement("div")
  document.body.append(el)
  const root = createRoot(el)
  clean = () => { act(() => root.unmount()); el.remove(); client.dispose() }
  const go = vi.fn()
  act(() => root.render(<RemyProvider client={client}><TooltipProvider>
    <NeedsYou cards={!full} full={full} onSeeAll={go} />
    <Proactive cards={!full} onChat={() => {}} />
    <Detail />
    <DetailHost container={document.body} go={() => {}} />
  </TooltipProvider></RemyProvider>))
  const button = (text: string) => [...el.querySelectorAll("button")].find((btn) => btn.textContent === text)
  return { client, el, button, go, sent, push, receive }
}

it("writes every reply in Review drafts when he opens it again with the first ones still coming", async () => {
  const mail = (id: string, draft?: string): FeedItem => ({ ...pending, id, title: id, reply_expected: true, ...(draft ? { draft } : {}) })
  const { button, sent, push } = mount([mail("gmail:a"), mail("gmail:b")], [], true)
  const inCard = (text: string) => [...document.querySelectorAll<HTMLButtonElement>("[role=dialog] button")].find((one) => one.textContent === text)!
  const asks = () => sent.flatMap((m) => m.type === "feed.draft" && m.explicit ? [m] : [])
  act(() => button("Draft 2 replies")!.click())
  await act(() => import("./drafts"))
  act(() => inCard("Cancel").click())
  push({ type: "feed", items: ["a", "b", "c", "d"].map((id) => mail("gmail:" + id)) })
  act(() => button("Draft 4 replies")!.click())
  expect(asks().map((m) => m.items)).toEqual([["gmail:a", "gmail:b"]])
  const first = [mail("gmail:a", "Yes"), mail("gmail:b", "Sure"), mail("gmail:c"), mail("gmail:d")]
  push({ type: "feed", id: asks()[0].id, items: first })
  // That answer is older than the list he has now, so none of it counts yet. The brain never writes one twice.
  expect(asks().map((m) => m.items)).toEqual([["gmail:a", "gmail:b"], ["gmail:a", "gmail:b", "gmail:c", "gmail:d"]])
  expect(inCard("Send 4 replies").disabled).toBe(true)
  push({ type: "feed", id: asks()[1].id, items: [...first.slice(0, 2), mail("gmail:c", "Done"), mail("gmail:d")] })
  expect(asks()).toHaveLength(2)
  push({ type: "feed", items: [...first.slice(0, 2), mail("gmail:c", "Done"), mail("gmail:d", "Noted")] })
  expect(inCard("Send 4 replies").disabled).toBe(true)
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 440)) })
  expect(sent.filter((m) => m.type === "feed.review").slice(-4).map((m) => m.reply.item)).toEqual(["gmail:a", "gmail:b", "gmail:c", "gmail:d"])
  expect(inCard("Send 4 replies").disabled).toBe(false)
})

it.each([true, false])("unknown mail opens Review, never a reply batch (full: %s)", (full) => {
  const { el, button, sent } = mount([pending, { ...pending, id: "gmail:other" }, { ...pending, id: "outlook:other", app: "outlook" }], [], full)
  expect(el.textContent).not.toMatch(/Waiting on your reply|Reply|Draft \d+ replies/)
  act(() => { button("Review")!.click(); window.dispatchEvent(new Event("remy:draft-all")) })
  expect(el.querySelector("output")!.textContent).toBe("gmail:pending")
  expect(sent.filter((m) => m.type === "feed.draft" || m.type === "feed.send")).toEqual([])
})

it("keeps only the matching sourced offer and does not hide a genuine reply", () => {
  const yes = { ...pending, title: "Can you make it?", id: "gmail:yes", reply_expected: true }
  const { el, sent } = mount([pending, yes], [offer(pending.id)])
  expect(el.textContent).toContain("Offer gmail:pending")
  expect(el.querySelectorAll("[data-item]")).toHaveLength(1)
  expect(sent.filter((m) => m.type === "feed.draft")).toMatchObject([{ items: [yes.id] }])
})

it("shows the total and a direct Inbox route even with only a due item and offers", () => {
  const { button, el, go } = mount([{ ...pending, id: "due", kind: "due", app: "linear" }], Array.from({ length: 10 }, (_, i) => offer(String(i))))
  expect(el.textContent).not.toMatch(/Nothing needs you/)
  expect(el.querySelector('[aria-label="10 from Remy"]')).not.toBeNull()
  act(() => button("Open Inbox")!.click())
  expect(go).toHaveBeenCalledTimes(1)
  act(() => button("Show 7 more")!.click())
  expect(el.textContent).toContain("Offer 9")
})

it("waits for a visit date before offering a calendar change, then waits for Add", () => {
  const ticket = { ...offer("concert"), title: "Symphony", ticket_needs_date: true as const, detail: "River Hall · What date are you going?" }
  const { el, button, sent } = mount([], [ticket])
  const field = el.querySelector<HTMLInputElement>('input[type="date"]')!
  expect(field?.value).toBe("")
  const choose = (date: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, date)
    field.dispatchEvent(new Event("change", { bubbles: true }))
  })
  choose("2000-01-01")
  expect(button("Add 1 item")).toBeUndefined()
  choose("2032-03-14")
  expect(button("Add 1 item")).toBeDefined()
  expect(button("Add 1 item")!.disabled).toBe(true)
  expect(el.textContent).toContain("All day")
  expect(sent.filter((m) => m.type === "calendar.create" || m.type === "feed.draft")).toEqual([])
})

it("holds a ticket against its originating Home and only writes the chosen local day on Add", async () => {
  const ticket = { ...offer("date"), title: "Symphony", ticket_needs_date: true as const }
  const { client, el, button, sent, push } = mount([], [ticket])
  const settings = (epoch: string) => push({ type: "settings", settings: { epoch, account_key: epoch, apps: [], hotkey: "" } })
  settings("one")
  const { from, to } = client.state.calendar!
  push({ type: "calendar", from, to, events: [], calendars: [{ id: "mac:demo", color: "#507EEC", source: "mac", name: "Personal", writable: true, shown: true }] })
  const choose = () => act(() => {
    const date = el.querySelector<HTMLInputElement>('input[type="date"]')!
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(date, "2032-03-14")
    date.dispatchEvent(new Event("change", { bubbles: true }))
  })
  choose()
  expect(el.textContent).toContain("Personal calendar")
  settings("two")
  expect(el.querySelector('input[type="date"]')).toBeNull()
  expect(sent.filter((m) => m.type === "calendar.create")).toEqual([])
  push({ type: "suggestions", suggestions: [ticket], used: 1 })
  const next = client.state.calendar ?? sent.filter((m) => m.type === "calendar.get").at(-1)!
  push({ type: "calendar", from: next.from, to: next.to, events: [], calendars: [{ id: "mac:demo", color: "#507EEC", source: "mac", name: "Personal", writable: true, shown: true }] })
  expect(el.querySelector<HTMLInputElement>('input[type="date"]')!.value).toBe("")
  choose()
  act(() => button("Add 1 item")!.click())
  const writes = sent.filter((m) => m.type === "calendar.create")
  expect(writes).toMatchObject([{ dedupe: true, epoch: "two", event: { calendar: "mac:demo", title: "Ticketed event", all_day: true, start: +new Date(2032, 2, 14), end: +new Date(2032, 2, 15) } }])
  await act(async () => push({ type: "ok", id: writes[0].id!, made: { verified: true, activity: "demo", undo: true } }))
  expect(button("Undo")).toBeDefined()
})

function readyTickets(tickets: Suggestion[]) {
  const view = mount([], tickets)
  const { client, push, el } = view
  push({ type: "settings", settings: { epoch: "one", apps: [], hotkey: "" } })
  const { from, to } = client.state.calendar!
  push({ type: "calendar", from, to, events: [], calendars: [{ id: "mac:demo", color: "#507EEC", source: "mac", name: "Personal", writable: true, shown: true }] })
  for (const field of el.querySelectorAll<HTMLInputElement>('input[type="date"]')) act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "2032-03-14")
    field.dispatchEvent(new Event("change", { bubbles: true }))
  })
  return view
}

it("keeps two different tickets on the same day distinct without exposing their mail IDs", async () => {
  const tickets = ["matinee", "evening"].map((id) => ({ ...offer(id), ticket_needs_date: true as const }))
  const { button, sent, push } = readyTickets(tickets)
  expect(sent.some((m) => m.type === "calendar.create")).toBe(false)
  for (const ticket of tickets) {
    act(() => button("Add 1 item")!.click())
    const write = sent.filter((m) => m.type === "calendar.create").at(-1)!
    expect(write.event.notes).toBe(cardRef(ticket.id))
    await act(async () => push({ type: "ok", id: write.id!, made: { verified: true, activity: "demo", undo: true } }))
  }
  const writes = sent.filter((m) => m.type === "calendar.create")
  expect(writes).toHaveLength(2)
  expect(writes[0].event.notes).not.toBe(writes[1].event.notes)
})

it.each(["googlecalendar", "outlook"])("does not promise Undo on a %s ticket", (source) => {
  const { el, client, push, sent } = readyTickets([{ ...offer("other"), ticket_needs_date: true }])
  const { from, to } = client.state.calendar!
  push({ type: "calendar", from, to, events: [], calendars: [{ id: source + ":demo", color: "#507EEC", source, name: "Work", writable: true, shown: true }] })
  expect(el.textContent).toContain("Work calendar")
  expect(el.textContent).toContain("Undo unavailable")
  expect(el.textContent).not.toContain("Undo for 24 hours")
  expect(sent.some((m) => m.type === "calendar.create")).toBe(false)
})

it("reopens an interrupted Add as unconfirmed, without offering a retry or claiming an existing event", () => {
  const ticket = { ...offer("pending"), ticket_needs_date: true as const }
  saveApplied({ suggestion: ticket.id, account: "one", at: Date.now(), steps: [{ step: "ticket-day", label: "Add to calendar", made: [] }] })
  const { el, sent } = readyTickets([ticket])
  expect(el.textContent).toMatch(/not confirmed/i)
  expect(el.textContent).not.toMatch(/Already there|Nothing was added|Add 1 item/)
  expect(sent.some((m) => m.type === "calendar.create")).toBe(false)
})

it.each(["gone", "updated", "expired", "offline", "read-only", "replaced"])("blocks a %s ticket or destination even before the screen updates", (reason) => {
  const ticket = { ...offer("source"), ticket_needs_date: true as const, expires_at: Date.now() + 60_000 }
  const { client, button, sent, receive } = readyTickets([ticket])
  const add = button("Add 1 item")!
  expect(add.disabled).toBe(false)
  const { from, to } = client.state.calendar!
  const now = vi.spyOn(Date, "now")
  try {
    act(() => {
      if (reason === "expired") now.mockReturnValue(ticket.expires_at)
      else if (reason === "offline") receive({ type: "connection", state: "offline" })
      else if (reason === "gone" || reason === "updated") receive({ type: "suggestions", suggestions: reason === "gone" ? [] : [{ ...ticket, at: ticket.at + 1 }] })
      else receive({ type: "calendar", from, to, events: [], calendars: [{ ...client.state.calendar!.calendars[0], id: reason === "replaced" ? "mac:new" : "mac:demo", writable: reason !== "read-only" }] })
      add.click()
    })
    expect(sent.some((m) => m.type === "calendar.create")).toBe(false)
  } finally {
    now.mockRestore()
  }
})
it("keeps a lost Add reply unconfirmed in the toast line and the reopened card, never a failure", async () => {
  const ticket = { ...offer("lost"), ticket_needs_date: true as const }
  const card = { version: 1 as const, type: "event" as const, title: "Ticket", facts: [], sources: [], ends_at: 2,
    steps: [{ id: "ticket-day", kind: "event" as const, label: "Add to calendar", checked: true, events: [{ title: "Ticketed event", start: 1, end: 2, all_day: true }] }] }
  const calendars = [{ id: "mac:demo", color: "#507EEC", source: "mac" as const, name: "Personal", writable: true, shown: true, default: true }]
  const lost = await applyCard({ cardWrite: async () => undefined, state: { homeGeneration: 0 } } as never, ticket.id, card, new Set(["ticket-day"]), { calendars, lists: [], tasks: [] }, Date.now(), { account: "one" })
  expect(appliedLine(lost)).toMatch(/not confirmed/)
  expect(appliedLine(lost)).not.toMatch(/didn.t go through/)
  const silent = await applyCard({ cardWrite: async (m: { id: string }) => ({ type: "calendar", id: m.id, from: 0, to: 1, calendars: [], events: [] }), state: { homeGeneration: 0 } } as never, ticket.id, card, new Set(["ticket-day"]), { calendars, lists: [], tasks: [] }, Date.now(), { account: "one" })
  expect(appliedLine(silent)).not.toMatch(/didn.t go through/)
  saveApplied(lost)
  const { el, sent } = readyTickets([ticket])
  expect(el.textContent).toMatch(/not confirmed/i)
  expect(el.textContent).not.toMatch(/didn.t go through|Add 1 item/)
  expect(sent.some((m) => m.type === "calendar.create")).toBe(false)
})

it.each([true, false])("someone he renamed goes by that name in Needs you and in Remy's offers (cards: %s)", (cards) => {
  const from = { name: "Marcus Bell", id: "marcus@example.com" }
  const { el, client } = mount([{ ...pending, from, reply_expected: true, draft: "Tuesday works." }], [{ ...offer("intro"), mail_actions: undefined, source: [{ app: "gmail", at: Date.now(), from: { name: "Marcus Bell", email: "marcus@example.com" }, text: "Intro call?" }] }], !cards)
  expect(el.textContent).toContain("Marcus Bell")
  expect(el.textContent).toContain("Marcus: “Intro call?”")
  const keep = (saved?: Parameters<typeof client.contacts.keep>[0]) => act(() => client.contacts.keep(saved))
  keep([{ id: "con", name: "Zelda Quill", emails: [{ value: "Marcus@example.com" }], phones: [] }])
  const renamed = () => {
    expect(el.textContent).toContain("Zelda Quill")
    expect(el.textContent).toContain("Zelda: “Intro call?”")
    expect(el.innerHTML).not.toContain("Marcus Bell")
  }
  renamed()
  keep(undefined)
  renamed()
  act(() => openDetail({ kind: "feed", id: pending.id }))
  const card = document.querySelector("[role=dialog]")!
  expect(card.textContent).toMatch(/ToZ+Q?Zelda Quill/)
  expect(card.textContent).not.toContain("Marcus Bell")
  act(() => { openDetail(null); client.contacts.clear() })
  expect(el.textContent).not.toContain("Zelda")
})
