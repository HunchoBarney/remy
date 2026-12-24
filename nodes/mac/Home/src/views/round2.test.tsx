// @vitest-environment happy-dom
import { act, type ReactNode } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { ActivityItem, Inbound, Outbound, Run } from "@/bridge/types"
import { TooltipProvider } from "@/components/ui/tooltip"
import { Composer } from "@/components/composer"
import { RemyProvider } from "@/state"
import { Chat } from "./chat"
import { Home } from "./home"
import { RunLine } from "./devices"
import { Activity } from "./activity"

const toast = vi.hoisted(() => Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }))
vi.mock("sonner", () => ({ toast }))
// Settings reads release notes from outside the package, which Vitest may not import; RunLine only needs its layout pieces.
vi.mock("@/views/settings", () => ({ Group: ({ children }: { children: ReactNode }) => <div>{children}</div>, Row: ({ children }: { children: ReactNode }) => <div>{children}</div> }))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate

const unmounts: (() => void)[] = []
afterEach(() => { unmounts.splice(0).forEach((u) => u()); toast.mockClear(); localStorage.clear() })

function mount(node: ReactNode) {
  let push: (m: Inbound) => void = () => {}
  const outbound: Outbound[] = []
  const client = new RemyClient({ send: (m) => outbound.push(m), subscribe: (l) => { push = l; return () => {} } })
  client.start()
  const el = document.createElement("div")
  document.body.append(el)
  const root = createRoot(el)
  act(() => root.render(<TooltipProvider><RemyProvider client={client}>{node}</RemyProvider></TooltipProvider>))
  unmounts.push(() => { act(() => root.unmount()); client.dispose(); el.remove() })
  return { el, client, outbound, push: (m: object) => act(() => push(m as Inbound)) }
}

function key(target: Element, key: string, options?: KeyboardEventInit) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options })
  act(() => { target.dispatchEvent(event) })
  return event
}

describe("Chat's Ask Remy (KAR-502 round 2)", () => {
  it("doesn't cover the transcript with suggestions just because Chat focused the field", () => {
    const { el } = mount(<Composer autoFocus />)
    expect(document.activeElement).toBe(el.querySelector("textarea"))
    expect(document.body.textContent).not.toContain("Tidy my windows")
    act(() => el.querySelector("textarea")!.click())
    expect(document.body.textContent).not.toContain("Tidy my windows")
    key(el.querySelector('[aria-label="Suggestions"]')!, "ArrowDown")
    expect(document.body.textContent).toContain("Tidy my windows")
  })

  it.each([false, true])("ignores empty Enter, including after clearing the draft (autoFocus: %s)", (autoFocus) => {
    const { el, client, outbound, push } = mount(<Composer autoFocus={autoFocus} />)
    const area = el.querySelector("textarea")!
    act(() => { area.focus(); area.click() })
    key(area, "Enter")
    push({ type: "turn", turn: { id: "1", who: "you", text: "A previous request", conversation: "c", at: 1 } })
    act(() => client.setComposerDraft("  "))
    key(area, "Enter")
    act(() => client.setComposerDraft(""))
    key(area, "Enter")
    expect(outbound.filter((m) => m.type === "request")).toEqual([])
    expect(document.body.textContent).not.toContain("A previous request")
  })

  it.each(["Tidy my windows", "A previous request", "Reply to Sam"])("puts %s in the draft without acting", (label) => {
    const { el, outbound, push } = mount(<Composer />)
    if (label === "A previous request") push({ type: "turn", turn: { id: "1", who: "you", text: label, conversation: "c", at: 1 } })
    if (label === "Reply to Sam") push({ type: "feed", items: [{ id: "1", kind: "reply", app: "gmail", from: { name: "Sam" } }] })
    const before = outbound.length
    key(el.querySelector('[aria-label="Suggestions"]')!, "ArrowDown")
    const option = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent === label)!
    act(() => option.click())
    expect(el.querySelector("textarea")!.value).toBe(label)
    expect(outbound).toHaveLength(before)
  })

  it("only submits a deliberate Enter on an editable draft", () => {
    const { el, client, outbound, push } = mount(<Composer />)
    const area = el.querySelector("textarea")!
    act(() => client.setComposerDraft("Hello"))
    expect(key(area, "Enter", { shiftKey: true }).defaultPrevented).toBe(false)
    key(area, "Enter", { isComposing: true })
    key(area, "Enter", { keyCode: 229 })
    key(area, "Enter", { repeat: true })
    push({ type: "voice", state: "listening", partial: "Voice preview" })
    key(area, "Enter")
    expect(outbound.filter((m) => m.type === "request")).toEqual([])
    push({ type: "voice", state: "idle" })
    key(area, "Enter")
    key(area, "Enter")
    expect(outbound.filter((m) => m.type === "request")).toMatchObject([{ text: "Hello" }])
  })

  it("opens a first-day Home starter as a draft instead of sending", () => {
    const go = vi.fn()
    const { el, outbound, push } = mount(<Home go={go} />)
    push({ type: "agenda", items: [] })
    act(() => el.querySelector<HTMLButtonElement>('[aria-label="Try Remy"] button')!.click())
    expect(outbound.filter((m) => m.type === "request")).toEqual([])
    expect(el.querySelector("textarea")!.value).toBe("What's due this week?")
    expect(go).toHaveBeenCalledWith("chat")
  })
})

describe("Chat reading position", () => {
  function transcript() {
    const { el, push, client } = mount(<Chat />)
    const turn = (id: string) => push({ type: "turn", turn: { id, who: "remy", text: id, conversation: "c", at: 1 } })
    turn("first")
    const list = el.querySelector("ol")!.parentElement!.parentElement!
    Object.defineProperties(list, { scrollHeight: { value: 1000 }, clientHeight: { value: 400 } })
    const scroll = (top: number) => act(() => {
      list.scrollTop = top
      list.dispatchEvent(new Event("scroll"))
    })
    return { el, push, client, turn, list, scroll }
  }

  it("leaves readers in place during voice changes and new replies until Jump to latest", () => {
    const { el, push, turn, list, scroll } = transcript()
    scroll(120)
    push({ type: "voice", state: "listening" })
    expect(list.scrollTop).toBe(120)
    push({ type: "voice", state: "idle" })
    turn("reply")
    expect(list.scrollTop).toBe(120)
    act(() => [...el.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Jump to latest")!.click())
    expect(list.scrollTop).toBeGreaterThanOrEqual(600)
    expect(el.textContent).not.toContain("Jump to latest")
  })

  it("only offsets by prepended messages when a reply and scroll happen during Load earlier", () => {
    const { el, client, outbound, push } = mount(<Chat />)
    const message = (id: string) => ({ id, who: "remy", text: id, conversation: "c", at: 1 })
    act(() => client.loadHistory())
    push({ type: "history", id: outbound.at(-1)!.id, turns: [message("first")], more: true })
    const list = el.querySelector("ol")!.parentElement!.parentElement!
    const first = list.querySelector("ol p")!.closest("li")!
    const addedAbove = () => list.textContent?.includes("older message") ? 400 : 0
    Object.defineProperty(first, "offsetTop", { get: () => 80 + addedAbove() })
    Object.defineProperties(list, {
      scrollHeight: { get: () => 1000 + addedAbove() + (list.textContent?.includes("reply") ? 150 : 0) },
      clientHeight: { value: 400 },
    })
    act(() => list.dispatchEvent(new Event("scroll")))
    act(() => [...list.querySelectorAll("button")].find((b) => b.textContent === "Load earlier")!.click())
    const earlier = outbound.at(-1)!
    expect(earlier).toMatchObject({ type: "history.get", before: "first" })
    push({ type: "turn", turn: message("reply") })
    expect(list.scrollTop).toBe(0)
    act(() => {
      list.scrollTop = 30
      list.dispatchEvent(new Event("scroll"))
    })
    push({ type: "history", id: earlier.id, turns: [message("older message")], more: false })
    expect(list.scrollTop).toBe(430)
  })

  it("follows near the end or after a local send, not blank Enter", () => {
    const { el, client, list, scroll, turn } = transcript()
    scroll(60)
    scroll(580)
    expect(list.scrollTop).toBe(580)
    turn("reply")
    expect(list.scrollTop).toBeGreaterThanOrEqual(600)
    scroll(100)
    const area = el.querySelector("textarea")!
    key(area, "Enter")
    expect(list.scrollTop).toBe(100)
    act(() => client.setComposerDraft("Go"))
    key(area, "Enter")
    expect(list.scrollTop).toBeGreaterThanOrEqual(600)
  })
})

describe("Devices' Working on (KAR-502 round 2)", () => {
  it("shows a stuck run's whole reason", () => {
    const reason = "Stuck on the OpenTable sign-in page for 2 min: it wants a code sent to the phone number ending in 0142"
    const run: Run = { id: "r", title: "Book a table", app: "Safari", device: "Mac", state: "running", stuck: reason }
    const { el } = mount(<RunLine run={run} />)
    const holder = [...el.querySelectorAll<HTMLElement>("*")].find((n) => n.childNodes.length === 1 && n.textContent === reason)!
    expect(holder.className).not.toContain("truncate")
  })
})

describe("Activity's Undo (KAR-502 round 2)", () => {
  it("says Undid only after the undo is confirmed, never when Remy refuses it", async () => {
    const item: ActivityItem = { id: "a1", at: Date.now(), app: "Calendar", text: "Moved 1:1 with Priya", undoable: true }
    const { el, outbound, push } = mount(<Activity />)
    push({ type: "features", types: ["feed.detail"] })
    push({ type: "activity", items: [item] })
    const undo = [...el.querySelectorAll("button")].find((b) => b.textContent?.includes("Undo"))!
    act(() => { undo.click(); undo.click() })
    const sent = outbound.filter((m) => m.type === "undo")
    expect(sent).toHaveLength(1)
    push({ type: "error", id: sent[0].id, error: "Remy can't undo that yet." })
    await act(async () => {})
    expect(toast).not.toHaveBeenCalled()
    expect(el.textContent).toContain("Remy can't undo that yet.")
  })
})
