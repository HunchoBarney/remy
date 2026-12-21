// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, describe, expect, it } from "vitest"
import { RemyClient } from "@/bridge/client"
import { mockCardOffers } from "@/bridge/mock-cards"
import type { Bridge, CalendarSource, Suggestion, TaskList } from "@/bridge/types"
import { applyCard } from "@/lib/card-apply"
import { TooltipProvider } from "@/components/ui/tooltip"
import { RemyProvider } from "@/state"
import { TypedCardView } from "./typed-card"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: (() => void)[] = []
afterEach(() => roots.splice(0).forEach((unmount) => unmount()))

function mount(s: Suggestion) {
  const client = new RemyClient({ send: () => {}, subscribe: () => () => {} } satisfies Bridge)
  const el = document.createElement("div")
  document.body.append(el)
  const root = createRoot(el)
  act(() => root.render(<RemyProvider client={client}><TooltipProvider><TypedCardView s={s} card={s.card!} feedback={null} /></TooltipProvider></RemyProvider>))
  roots.push(() => { act(() => root.unmount()); el.remove() })
  return el
}

const shown = (el: HTMLElement) => [...el.querySelectorAll("[data-writes]")].map((n) => n.textContent)
const where = {
  calendars: [{ id: "mac:home", name: "Home", source: "mac", color: "#000", writable: true, shown: true, default: true } satisfies CalendarSource],
  lists: [{ id: "mac:reminders", name: "Reminders", source: "mac", writable: true, default: true } satisfies TaskList],
  tasks: [],
}

async function written(s: Suggestion, exact: boolean) {
  const sent: Record<string, any>[] = []
  let n = 0
  const client = { cardWrite: async (m: Record<string, any>) => { sent.push(m); n++; return { type: "ok", id: "x", made: { id: "mac:" + n, activity: "a" + n, verified: true, undo: true } } } }
  const card = s.card!
  await applyCard(client as never, s.id, card, new Set(card.steps.filter((step) => step.checked).map((step) => step.id)), where, 0, { exact })
  return sent.map((m) => m.type === "calendar.create" ? "“" + m.event.title + "”" + (m.event.place ? " at " + m.event.place : "") : "“" + m.task.title + "”")
}

describe("a typed card shows what its yes writes (KAR-376)", () => {
  it("keeps quoted facts above the detail target and shows their source on focus", async () => {
    const s = mockCardOffers(0)[0]
    const el = mount(s)
    const fact = el.querySelector<HTMLElement>("dd [data-slot=tooltip-trigger]")!
    expect(fact.classList.contains("relative") && fact.classList.contains("z-[2]")).toBe(true)
    await act(async () => fact.focus())
    expect(document.querySelector("[role=tooltip]")?.textContent).toContain(s.card!.facts.find(f => f.quote)!.quote)
  })

  it("lists every title and location exactly as the yes sends them, with amounts and links left out and with them included", async () => {
    let ticked = 0
    for (const s of mockCardOffers(0)) {
      const el = mount(s)
      expect(shown(el), s.card!.title).toEqual(await written(s, false))
      const box = [...el.querySelectorAll("label")].find((label) => label.textContent?.includes("Include amounts and email links"))?.querySelector("button")
      if (!box) continue
      act(() => box.click())
      ticked++
      expect(shown(el), s.card!.title + " (included)").toEqual(await written(s, true))
      expect(shown(el)).not.toEqual(await written(s, false))
    }
    expect(ticked).toBeGreaterThan(0)
  })
})
