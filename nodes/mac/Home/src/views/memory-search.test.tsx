// @vitest-environment happy-dom
import { act, StrictMode, type ReactNode } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { Fact, Inbound, Outbound } from "@/bridge/types"
import { TooltipProvider } from "@/components/ui/tooltip"
import { openDetail } from "@/lib/detail"
import { Shell } from "@/shell"
import { RemyProvider } from "@/state"
import { Memory } from "./memory"

vi.mock("@/views/settings", () => ({ SettingsView: () => null }))
vi.mock("@/views/home", () => ({ Home: () => null }))
vi.mock("@/components/home-dither", () => ({ HomeDither: () => null }))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate

const note: Fact = { id: "n", kind: "note", text: "Checkout retries: preserve the order ID.", source: "saved", at: 1 }
const fact: Fact = { id: "f", kind: "preference", text: "Checkout with store credit", source: "learned", at: 2 }
const unmounts: (() => void)[] = []
afterEach(() => {
  unmounts.splice(0).forEach((unmount) => unmount())
  openDetail(null)
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function mount(node: ReactNode) {
  vi.useFakeTimers()
  let receive: (message: Inbound) => void = () => {}
  const sent: Outbound[] = []
  const client = new RemyClient({ send: (m) => sent.push(m), subscribe: (listener) => { receive = listener; return () => {} } })
  client.start()
  const push = (message: Inbound) => act(() => receive(message))
  push({ type: "connection", state: "online" })
  push({ type: "memory", id: sent.find((m) => m.type === "memory.list")!.id, facts: [note, fact], learning: true })
  const el = document.createElement("div")
  document.body.append(el)
  const root = createRoot(el)
  act(() => root.render(<TooltipProvider><RemyProvider client={client}>{node}</RemyProvider></TooltipProvider>))
  unmounts.push(() => { act(() => root.unmount()); el.remove(); client.dispose() })
  const searches = () => sent.filter((m) => m.type === "memory.list" && m.query)
  return { el, push, sent, searches, client, receive }
}

function type(input: HTMLInputElement, text: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text)
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
}

describe("Memory search", () => {
  it("does not send a pending search to a different Home, even before React commits the reset", () => {
    const { el, receive, searches } = mount(<Memory />)
    type(el.querySelector("input")!, "private search")
    act(() => {
      receive({ type: "snapshot.clear" })
      receive({ type: "memory", facts: [fact], learning: true })
      vi.advanceTimersByTime(250)
    })
    expect(searches()).toHaveLength(0)
    expect(el.querySelector("input")!.value).toBe("")
  })

  it("does not replay a previous Home's query after reconnect", () => {
    const { el, push, searches } = mount(<Memory />)
    push({ type: "connection", state: "offline" })
    type(el.querySelector("input")!, "private search")
    push({ type: "snapshot.clear" })
    push({ type: "connection", state: "online" })
    act(() => vi.advanceTimersByTime(250))
    expect(searches()).toHaveLength(0)
  })

  it("distinguishes a failed search from zero matches and retries the same query", () => {
    const { el, push, searches } = mount(<Memory />)
    const input = el.querySelector("input")!
    type(input, "  favorite beverage  ")
    act(() => vi.advanceTimersByTime(200))
    push({ type: "error", id: searches()[0].id, error: "Unavailable" })
    expect(el.textContent).not.toContain("No matches")
    expect(el.querySelector('[role="alert"]')?.textContent).toMatch(/search.*Retry/i)
    const retry = el.querySelector<HTMLButtonElement>('[role="alert"] button')!
    act(() => { retry.click(); retry.click() })
    expect(searches()).toHaveLength(2)
    expect(searches()[1]).toMatchObject({ query: "favorite beverage" })
    expect(input.value).toBe("  favorite beverage  ")
    expect(el.textContent).not.toContain("No matches")
    push({ type: "memory", id: searches()[1].id, facts: [], learning: true })
    expect(el.textContent).toContain("No matches")
    expect(el.querySelector('[role="alert"]')).toBeNull()
  })

  it("labels partial local hits and drops errors and late replies when the query changes", () => {
    const { el, push, searches } = mount(<Memory />)
    const input = el.querySelector("input")!
    type(input, "retries")
    act(() => vi.advanceTimersByTime(200))
    push({ type: "error", id: searches()[0].id, error: "Unavailable" })
    expect(el.textContent).toContain(note.text)
    expect(el.querySelector('[role="alert"]')?.textContent).toMatch(/local/i)
    type(input, "credit")
    expect(el.querySelector('[role="alert"]')).toBeNull()
    act(() => vi.advanceTimersByTime(200))
    type(input, "beverage")
    push({ type: "error", id: searches()[1].id, error: "Late" })
    expect(el.querySelector('[role="alert"]')).toBeNull()
    expect(el.textContent).not.toContain("No matches")
    type(input, " ")
    act(() => vi.advanceTimersByTime(200))
    expect(searches()).toHaveLength(2)
    expect(el.textContent).toContain(note.text)
  })

  it("keeps offline matches local and refreshes the active search after reconnecting", () => {
    const { el, push, searches } = mount(<Memory />)
    push({ type: "connection", state: "offline" })
    type(el.querySelector("input")!, "credit")
    act(() => vi.advanceTimersByTime(200))
    expect(searches()).toHaveLength(0)
    expect(el.textContent).toContain(fact.text)
    expect(el.textContent).toContain("Offline")
    push({ type: "connection", state: "online" })
    act(() => vi.advanceTimersByTime(200))
    expect(searches()).toMatchObject([{ query: "credit" }])
  })
})

function key(key: string, metaKey = false) {
  act(() => {
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, metaKey, bubbles: true, cancelable: true }))
  })
}

describe("Memory edits", () => {
  it.each(["one", "all"])("cannot confirm an old Forget %s dialog while the Home changes", (scope) => {
    const { el, receive, sent } = mount(<Memory />)
    const open = scope === "all"
      ? [...el.querySelectorAll("button")].find((b) => b.textContent === "Forget everything")
      : el.querySelector<HTMLButtonElement>('button[aria-label^="Forget “"]')
    act(() => open!.click())
    const dialog = document.querySelector('[role="alertdialog"]')!
    const confirm = [...dialog.querySelectorAll("button")].find((b) => b.textContent?.startsWith("Forget"))!
    act(() => {
      receive({ type: "snapshot.clear" })
      receive({ type: "memory", facts: [{ ...fact, text: "New preference" }], learning: true })
      confirm.click()
    })
    expect(sent.filter((m) => m.type === "memory.forget")).toHaveLength(0)
    expect(document.querySelector('[role="alertdialog"]')).toBeNull()
  })

  it("cannot retry an old edit in a new Home with the same fact ID", async () => {
    const { el, sent, receive, push, client } = mount(<Memory />)
    const updates = () => sent.filter((m) => m.type === "memory.update")
    const edit = () => {
      act(() => el.querySelector<HTMLButtonElement>('button[aria-label^="Edit “"]')!.click())
      return el.querySelector<HTMLInputElement>('input[aria-label="Edit fact"]')!
    }
    type(edit(), "Private edit")
    key("Enter")
    push({ type: "error", id: updates()[0].id, error: "Rejected" })
    const retry = el.querySelector<HTMLButtonElement>('[role="alert"] button')!
    const next = { ...fact, text: "Other preference" }
    act(() => {
      receive({ type: "snapshot.clear" })
      receive({ type: "memory", facts: [next], learning: true })
      retry.click()
    })
    expect(updates()).toHaveLength(1)
    expect(el.querySelector('[role="alert"]')).toBeNull()
    await act(async () => {
      const write = client.write({ type: "memory.update", fact: next.id, text: "Other update" }, `fact-${next.id}`, "memory")
      receive({ type: "error", id: updates().at(-1)!.id, error: "Rejected again" })
      await write
    })
    expect(edit().value).toBe(next.text)
  })

  it("refreshes the search after retry succeeds with a replacement fact ID", async () => {
    const { el, push, sent, searches } = mount(<Memory />)
    type(el.querySelector("input")!, "checkout")
    act(() => vi.advanceTimersByTime(200))
    push({ type: "memory", id: searches()[0].id, facts: [fact], learning: true })
    act(() => el.querySelector<HTMLButtonElement>(`button[aria-label="Edit “${fact.text}”"]`)!.click())
    const replacement = { ...fact, id: "new", text: "Checkout with cash" }
    type(el.querySelector<HTMLInputElement>('input[aria-label="Edit fact"]')!, replacement.text)
    key("Enter")
    const updates = () => sent.filter((m) => m.type === "memory.update")
    push({ type: "error", id: updates()[0].id, error: "Update failed" })
    act(() => el.querySelector<HTMLButtonElement>('[role="alert"] button')!.click())
    await act(async () => push({ type: "memory", id: updates()[1].id, facts: [replacement, note], learning: true }))
    act(() => vi.advanceTimersByTime(200))
    expect(searches()).toMatchObject([{ query: "checkout" }, { query: "checkout" }])
    push({ type: "memory", id: searches()[1].id, facts: [replacement], learning: true })
    act(() => el.querySelector<HTMLButtonElement>(`button[aria-label="Edit “${replacement.text}”"]`)!.click())
    type(el.querySelector<HTMLInputElement>('input[aria-label="Edit fact"]')!, "Checkout with credit")
    key("Enter")
    expect(updates()[2]).toMatchObject({ fact: replacement.id, text: "Checkout with credit" })
  })

  it("restores a rejected edit across Chat and retries once with the attempted text", async () => {
    const { el, push, sent } = mount(<Shell native={false} />)
    const coffee = { ...fact, text: "Coffee" }
    const updates = () => sent.filter((m) => m.type === "memory.update")
    const go = async (view: string) => view === "Notes & Memory" ? openFacts(el) : act(async () => el.querySelector<HTMLButtonElement>(`nav [aria-label="${view}"]`)!.click())
    const edit = () => {
      act(() => el.querySelector<HTMLButtonElement>('button[aria-label^="Edit “Coffee"]')!.click())
      return el.querySelector<HTMLInputElement>('input[aria-label="Edit fact"]')!
    }
    push({ type: "memory", facts: [coffee, note], learning: true })
    await go("Notes & Memory")
    type(edit(), "Coffee with oat milk")
    key("Enter")
    expect(updates()).toMatchObject([{ fact: coffee.id, text: "Coffee with oat milk" }])
    await go("Chat")
    push({ type: "error", id: updates()[0].id, error: "Update failed" })
    await go("Notes & Memory")
    expect(el.querySelector('[role="alert"]')?.textContent).toContain("Update failed")
    expect(edit().value).toBe("Coffee with oat milk")
    key("Escape")
    const retry = [...el.querySelectorAll('button')].find((button) => button.textContent === "Retry")
    expect(retry).toBeDefined()
    act(() => { retry!.click(); retry!.click() })
    expect(updates()).toHaveLength(2)
    expect(updates()[1]).toMatchObject({ fact: coffee.id, text: "Coffee with oat milk" })
    push({ type: "memory", id: updates()[1].id, facts: [{ ...coffee, text: "Coffee with oat milk" }, note], learning: true })
    await go("Chat")
    push({ type: "memory", facts: [{ ...coffee, text: "Coffee with cream" }, note], learning: true })
    await go("Notes & Memory")
    expect(el.querySelector('[role="alert"]')).toBeNull()
    expect(edit().value).toBe("Coffee with cream")
  })

  it("does not retry on blur when the recovered draft hasn't changed", () => {
    const { el, push, sent } = mount(<Memory />)
    const edit = el.querySelector<HTMLButtonElement>(`button[aria-label="Edit “${fact.text}”"]`)!
    act(() => edit.click())
    type(el.querySelector<HTMLInputElement>('input[aria-label="Edit fact"]')!, "Coffee")
    key("Enter")
    const update = sent.find((m) => m.type === "memory.update")!
    push({ type: "error", id: update.id, error: "Update failed" })
    act(() => el.querySelector<HTMLButtonElement>(`button[aria-label="Edit “${fact.text}”"]`)!.click())
    const input = el.querySelector<HTMLInputElement>('input[aria-label="Edit fact"]')!
    expect(input.value).toBe("Coffee")
    act(() => input.blur())
    expect(sent.filter((m) => m.type === "memory.update")).toHaveLength(1)
    expect(el.querySelector('[role="alert"]')?.textContent).toContain("Retry")
  })
})

async function openFacts(el: HTMLElement) {
  await act(async () => el.querySelector<HTMLButtonElement>('nav [aria-label="Notes & Memory"]')!.click())
  await act(async () => { await vi.dynamicImportSettled() })
  const tab = [...el.querySelectorAll<HTMLElement>('[role="tab"]')].find((t) => t.textContent === "Memory")!
  await act(async () => { tab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })) })
  await act(async () => [...el.querySelectorAll("button")].find((b) => b.textContent === "Facts")!.click())
}

function palette(query: string) {
  key("k", true)
  const input = document.querySelector<HTMLInputElement>("[cmdk-input]")!
  act(() => input.focus())
  type(input, query)
  return [...document.querySelectorAll<HTMLElement>("[cmdk-item]")]
}

describe("⌘K search", () => {
  it("offers saved notes, facts and matching threads before Ask and opens the note on Enter", async () => {
    const { el, push, sent, searches } = mount(<Shell native={false} />)
    push({ type: "turn", turn: { id: "t", conversation: "c", who: "you", text: "Checkout timeline", at: 3 } })
    push({ type: "feed", items: [{ id: "i", title: "Checkout review", app: "slack", kind: "mention", at: 4 }] })
    const items = palette("  CHECKOUT  ")
    const labels = items.map((item) => item.textContent?.trim())
    expect(labels).toEqual([note.text, fact.text, "Checkout timeline", "Checkout review", "Ask Remy “CHECKOUT”"])
    await act(async () => key("Enter"))
    await act(async () => { await vi.dynamicImportSettled() })
    expect(el.querySelector("main")?.textContent).toContain(note.text)
    expect(el.querySelector("main")?.textContent).not.toContain(fact.text)
    expect(sent.some((m) => m.type === "request")).toBe(false)
    expect(searches()).toHaveLength(0)
  })

  it("jumps to the matching chat turn instead of asking it again", () => {
    const { push, sent } = mount(<StrictMode><Shell native={false} /></StrictMode>)
    push({ type: "turn", turn: { id: "older", conversation: "a", who: "you", text: "Check the order", at: 1 } })
    push({ type: "turn", turn: { id: "newer", conversation: "b", who: "remy", text: "Another thread", at: 2 } })
    const scroll = vi.spyOn(Element.prototype, "scrollIntoView")
    const bottom = vi.spyOn(Element.prototype, "scrollTo")
    const [item] = palette("Check the order")
    expect(item.textContent?.trim()).toBe("Check the order")
    act(() => item.click())
    expect(scroll.mock.contexts.some((el) => el instanceof HTMLLIElement && el.textContent?.includes("Check the order"))).toBe(true)
    expect(bottom.mock.contexts.some((el) => el instanceof Element && el.querySelector("ol"))).toBe(false)
    expect(sent.some((m) => m.type === "request")).toBe(false)
  })

  it("does not hide a sixth match and drops the selection after leaving Memory", async () => {
    const { el, push } = mount(<Shell native={false} />)
    const facts = Array.from({ length: 6 }, (_, i) => ({ ...note, id: String(i), text: `Checkout #${i}` }))
    push({ type: "memory", facts, learning: true })
    const result = palette("checkout").find((item) => item.textContent === "Checkout #5")
    expect(result).toBeDefined()
    await act(async () => result!.click())
    await act(async () => { await vi.dynamicImportSettled() })
    expect(el.querySelector("main")?.textContent).not.toContain("Checkout #0")
    expect(el.querySelector<HTMLInputElement>('input[aria-label="Search memory"]')?.value).toBe("Checkout #5")
    act(() => el.querySelector<HTMLButtonElement>('nav [aria-label="Home"]')!.click())
    await act(async () => el.querySelector<HTMLButtonElement>('nav [aria-label="Notes & Memory"]')!.click())
    await act(async () => { await vi.dynamicImportSettled() })
    expect(el.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("Notes")
    await openFacts(el)
    expect(el.querySelector("main")?.textContent).toContain("Checkout #0")
  })

  it("puts the cursor on the page it opens, so what he presses next works there", async () => {
    const { el } = mount(<Shell native={false} />)
    const item = palette("settings").find((row) => row.dataset.value === "Settings")!
    await act(async () => item.click())
    await act(async () => { await vi.dynamicImportSettled() })
    await act(async () => { vi.advanceTimersByTime(1000) })
    expect(document.querySelector("[cmdk-input]")).toBeNull()
    expect(document.activeElement).toBe(el.querySelector("[data-page]"))
  })

  it("gives keyboard focus to the fact it opens, and keeps it once the palette has closed", async () => {
    const { el, push } = mount(<Shell native={false} />)
    const facts = Array.from({ length: 3 }, (_, i) => ({ ...note, id: String(i), text: `Checkout #${i}` }))
    push({ type: "memory", facts, learning: true })
    const result = palette("checkout").find((item) => item.textContent === "Checkout #1")!
    await act(async () => result.click())
    await act(async () => { await vi.dynamicImportSettled() })
    await act(async () => { vi.advanceTimersByTime(1000) })
    expect(document.querySelector("[cmdk-input]")).toBeNull()
    expect(document.activeElement).toBe(el.querySelector('[data-fact="1"]'))
  })

  it("caps each result group and says how many more match", () => {
    const { push } = mount(<Shell native={false} />)
    push({ type: "memory", facts: Array.from({ length: 9 }, (_, i) => ({ ...note, id: String(i), text: `Checkout #${i}` })), learning: true })
    for (let i = 0; i < 8; i++) push({ type: "turn", turn: { id: `t${i}`, conversation: `c${i}`, who: "you", text: `Checkout chat ${i}`, at: i } })
    push({ type: "feed", items: Array.from({ length: 7 }, (_, i) => ({ id: `i${i}`, title: `Checkout thread ${i}`, app: "slack", kind: "mention" as const, at: i })) })
    palette("checkout")
    const groups = [...document.querySelectorAll<HTMLElement>("[cmdk-group]")].filter((group) => group.querySelector("[cmdk-item]"))
      .map((group) => [group.querySelector("[cmdk-group-heading]")?.textContent, group.querySelectorAll("[cmdk-item]").length])
    expect(groups.slice(0, 3)).toEqual([["Memory · 6 of 9", 6], ["Chat · 6 of 8", 6], ["Inbox · 6 of 7", 6]])
    expect(document.body.textContent).toContain("Checkout chat 7")
  })

  it("opens a thread by its message text without sending anything", async () => {
    const { el, push, sent } = mount(<Shell native={false} />)
    push({ type: "feed", items: [{ id: "i", title: "Review", app: "slack", kind: "mention", at: 4, thread: [
      { app: "slack", at: 3, from: { name: "A" }, text: "Check the order" },
    ] }] })
    const [item] = palette("Check the order")
    expect(item.textContent).toContain("Review")
    act(() => item.click())
    await act(async () => { await vi.dynamicImportSettled() })
    expect(el.querySelector('[role="dialog"]')?.textContent).toContain("Check the order")
    expect(sent.some((m) => m.type === "request" || m.type === "feed.send")).toBe(false)
  })

  it("opens the selected thread on Enter and returns focus on Escape", async () => {
    const { el, push, sent } = mount(<Shell native={false} />)
    push({ type: "feed", items: ["Packing", "Delivery"].map((title, i) => ({
      id: `i${i}`, title, app: "slack", kind: "mention" as const, at: 4 - i,
      thread: [{ app: "slack", at: 2, from: { name: "A" }, text: `Order update: ${title}` }],
    })) })
    const trigger = [...el.querySelectorAll("button")].find((b) => b.textContent?.includes("Search"))!
    act(() => trigger.focus())
    const [first, second] = palette("Order update")
    expect(first.getAttribute("aria-selected")).toBe("true")
    key("ArrowDown")
    expect(second.getAttribute("aria-selected")).toBe("true")
    expect(second.textContent).toContain("Delivery")
    key("Enter")
    await act(async () => { await vi.dynamicImportSettled() })
    await act(async () => { vi.advanceTimersByTime(1000) })
    expect(document.querySelector("[cmdk-input]")).toBeNull()
    const dialog = el.querySelector('[role="dialog"]')
    expect(dialog?.textContent).toContain("Order update: Delivery")
    expect(dialog?.textContent).not.toContain("Order update: Packing")
    expect(document.activeElement).toBe(dialog)
    key("Escape")
    await act(async () => { vi.advanceTimersByTime(1000) })
    expect(document.activeElement).toBe(trigger)
    expect(sent.some((m) => m.type === "request" || m.type === "feed.send")).toBe(false)
  })

  it("lists contact matches before Memory, Chat and Inbox, keeps Ask last and selects no contact for a reset Home", () => {
    const { el, push, sent, client, receive } = mount(<Shell native={false} />)
    push({ type: "apps", apps: [{ slug: "gmail", name: "Gmail", status: "connected" }] })
    push({ type: "feed", id: sent.find((m) => m.type === "feed.get")!.id, contacts: [{ app: "gmail", id: "1", name: "Checkout Desk", handle: "desk@example.com", title: "Order", at: 1 }], items: [{ id: "i", title: "Checkout review", app: "slack", kind: "mention", at: 4 }] })
    push({ type: "turn", turn: { id: "t", conversation: "c", who: "you", text: "Checkout timeline", at: 3 } })
    const groups = () => [...document.querySelectorAll<HTMLElement>("[cmdk-group]")].filter((group) => group.querySelector("[cmdk-item]")).map((group) => group.querySelector("[cmdk-group-heading]")?.textContent)
    palette("checkout")
    expect(groups()).toEqual(["Contacts", "Memory", "Chat", "Inbox", "Ask"])
    const input = document.querySelector<HTMLInputElement>("[cmdk-input]")!
    type(input, "desk")
    expect(groups()).toEqual(["Contacts", "Ask"])
    const contact = document.querySelector<HTMLElement>("[cmdk-item]")!
    expect(contact.textContent).toContain("Checkout Desk")
    act(() => { receive({ type: "snapshot.clear" }); contact.click() })
    expect(client.contacts.snapshot().focus).toBeUndefined()
    expect(el.querySelector("[data-shell]")?.getAttribute("data-shell")).toBe("home")
  })

  it("clears a dismissed search and only asks on an intentional selection", () => {
    const { sent } = mount(<Shell native={false} />)
    palette("checkout")
    key("Escape")
    key("k", true)
    const input = document.querySelector<HTMLInputElement>("[cmdk-input]")!
    expect(input.value).toBe("")
    expect(document.body.textContent).not.toContain(note.text)
    act(() => input.focus())
    type(input, "unmatched question")
    key("Enter")
    expect(sent.filter((m) => m.type === "request")).toMatchObject([{ text: "unmatched question" }])
  })
})
