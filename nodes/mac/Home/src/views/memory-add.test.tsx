// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { Fact, Inbound, Outbound } from "@/bridge/types"
import { RemyProvider } from "@/state"
import { Memory } from "./memory"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate

let cleanup: () => void
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function mount(facts: Fact[] = []) {
  vi.stubGlobal("webkit", { messageHandlers: { remy: { postMessage: vi.fn() } } })
  let receive!: (message: Inbound) => void
  const sent: Outbound[] = []
  const client = new RemyClient({ send: m => sent.push(m), subscribe(fn) { receive = fn; return () => {} } })
  client.start()
  const el = document.createElement("div")
  document.body.append(el)
  const root = createRoot(el)
  cleanup = () => { act(() => root.unmount()); el.remove(); client.dispose() }
  const session = (notes_session?: string) => receive({ type: "settings", settings: { hotkey: "", apps: [], notes_session } })
  session("current")
  receive({ type: "connection", state: "online" })
  receive({ type: "features", types: ["memory.remember"] })
  receive({ type: "memory", facts, learning: false })
  act(() => root.render(<RemyProvider client={client}><Memory /></RemyProvider>))
  return { el, receive, session, adds: () => sent.filter(m => m.type === "memory.remember") }
}

const button = (name: string) => [...document.querySelectorAll("button")].find(b => b.textContent === name)!
const field = () => document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Fact"]')!
function type(input: HTMLTextAreaElement | HTMLInputElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")!.set!.call(input, value)
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
}

it("adds from empty with learning paused, preserving the draft until an explicit save receipt", async () => {
  const { el, receive, adds } = mount()
  expect(el.textContent).toContain("Nothing yet")
  act(() => button("Add fact").click())
  type(field(), " \n ")
  expect(button("Save fact").disabled).toBe(true)
  const longest = "For deliveries, use the entrance by the blue gate. ".repeat(10).slice(0, 499) + "."
  type(field(), longest + "!")
  expect(button("Save fact").disabled).toBe(true)
  type(field(), longest)
  expect(button("Save fact").disabled).toBe(false)
  type(field(), "  Prefer   green\ntea. ")
  const save = button("Save fact")
  act(() => { save.click(); save.click() })
  expect(adds()).toEqual([{ type: "memory.remember", id: expect.any(String), session: "current", text: "Prefer green tea." }])
  const id = adds()[0].id
  act(() => receive({ type: "memory", id, facts: [], learning: false }))
  expect(field().disabled).toBe(true)
  await act(async () => receive({ type: "error", id, error: "Couldn't save this fact." }))
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("Couldn't save")
  expect(field().value).toBe("  Prefer   green\ntea. ")
  type(field(), "Prefer mint tea.")
  expect(document.querySelector('[role="alert"]')).toBeNull()
  act(() => button("Save fact").click())
  expect(adds()[1].text).toBe("Prefer mint tea.")
  const fact: Fact = { id: "fact-1", text: "Prefer mint tea.", kind: "note", source: "saved", fromNote: true, at: 1 }
  await act(async () => receive({ type: "memory", id: adds()[1].id, facts: [fact], remembered: fact.id, learning: false }))
  expect(field()).toBeNull()
  expect(el.textContent).toContain(fact.text)
  expect(el.textContent).not.toContain("From note")
})

it("clears a filter only on success and discards cancelled text", async () => {
  const fact: Fact = { id: "fact-1", text: "Tea", kind: "preference", source: "saved", at: 1 }
  const { el, receive, adds } = mount([fact])
  const search = el.querySelector<HTMLInputElement>('input[type="search"]')!
  type(search, "Tea")
  act(() => button("Add fact").click())
  type(field(), "Discard")
  act(() => button("Cancel").click())
  expect(search.value).toBe("Tea")
  expect(adds()).toHaveLength(0)
  act(() => button("Add fact").click())
  expect(field().value).toBe("")
  type(field(), "Coffee")
  act(() => button("Save fact").click())
  const added: Fact = { ...fact, kind: "note", fromNote: true, text: "Coffee", id: "fact-2" }
  await act(async () => receive({ type: "memory", id: adds()[0].id, facts: [added, fact], remembered: added.id, learning: false }))
  expect(search.value).toBe("")
  expect(el.textContent).toContain("Coffee")
  expect(el.textContent).toContain("Tea")
})

it("requires a live session and feature, and cannot send an old draft across a Home change", () => {
  const { session, receive, adds } = mount()
  act(() => session())
  expect(button("Add fact").disabled).toBe(true)
  act(() => { session("current"); receive({ type: "features", types: [] }) })
  expect(button("Add fact").disabled).toBe(true)
  act(() => receive({ type: "features", types: ["memory.remember"] }))
  act(() => button("Add fact").click())
  type(field(), "Do not carry over")
  act(() => receive({ type: "connection", state: "offline" }))
  expect(button("Save fact").disabled).toBe(true)
  act(() => receive({ type: "connection", state: "online" }))
  const save = button("Save fact")
  expect(save.disabled).toBe(false)
  act(() => {
    receive({ type: "snapshot.clear" })
    session("new")
    receive({ type: "memory", facts: [], learning: false })
    save.click()
  })
  expect(adds()).toHaveLength(0)
  expect(field()).toBeNull()
})
