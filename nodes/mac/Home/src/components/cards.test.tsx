// @vitest-environment happy-dom
import { MotionConfig } from "motion/react"
import { act, type ReactNode } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { Bridge, Outbound, Run } from "@/bridge/types"
import { RemyProvider } from "@/state"
import { ConfirmCard, ReviewCard, RunCard } from "./cards"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: (() => void)[] = []
afterEach(() => roots.splice(0).forEach((unmount) => unmount()))

function mount(node: ReactNode) {
  const outbound: Outbound[] = []
  const client = new RemyClient({ send: (message) => outbound.push(message), subscribe: () => () => {} } satisfies Bridge)
  const el = document.createElement("div")
  document.body.append(el)
  const root = createRoot(el)
  const render = (next: ReactNode) => act(() => root.render(<RemyProvider client={client}>{next}</RemyProvider>))
  render(node)
  roots.push(() => { act(() => root.unmount()); el.remove() })
  return { el, outbound, render }
}

const byText = (el: HTMLElement, text: string) => [...el.querySelectorAll<HTMLElement>("*")].filter((n) => [...n.childNodes].some((c) => c.nodeType === 3 && c.textContent?.includes(text)))
const button = (el: HTMLElement, name: string) => [...el.querySelectorAll("button")].find((b) => b.textContent?.trim() === name)!
const reason = "Stuck on the OpenTable sign-in page for 2 min: it wants a code sent to the phone number ending in 0142"
const run: Run = { id: "r", title: "Book a table for six, 7:30 pm", app: "Safari", device: "Mac", state: "running", started_at: 0 }

describe("Home cards (KAR-502)", () => {
  it("shows a stuck run's whole reason instead of cutting it to one line", () => {
    const { el } = mount(<RunCard run={{ ...run, stuck: reason }} color="#507EEC" />)
    const [holder] = byText(el, reason)
    expect(holder.className).not.toContain("truncate")
    expect(holder.title).toBe(reason)
  })

  it("moves a run's bar without a transition while Remy's motion is reduced", () => {
    const card = <RunCard run={{ ...run, step: "Reading", progress: 0.4 }} color="#507EEC" />
    const { el, render } = mount(<MotionConfig reducedMotion="never">{card}</MotionConfig>)
    const eased = () => el.querySelector(".origin-left")!.className.includes("transition-transform")
    expect(eased()).toBe(true)
    render(<MotionConfig key="reduced" reducedMotion="always">{card}</MotionConfig>)
    expect(eased()).toBe(false)
  })

  it("shows what a waiting run waits for in full", () => {
    const step = "Waiting for your yes before paying $12,480.00 to Northwind Industries Holdings"
    const { el } = mount(<RunCard run={{ ...run, state: "waiting", step }} color="#507EEC" />)
    expect(byText(el, step)[0].className).not.toContain("truncate")
  })

  it("sends one stop when Stop is pressed twice", () => {
    const { el, outbound } = mount(<RunCard run={{ ...run, step: "Signing in" }} color="#507EEC" />)
    act(() => { button(el, "Stop").click(); button(el, "Stop").click() })
    expect(outbound.filter((m) => m.type === "stop")).toHaveLength(1)
  })

  it("sends one answer when a yes card is pressed twice", () => {
    const { el, outbound } = mount(<ConfirmCard confirm={{ id: "c-pay", prompt: "Pay $12,480.00?", kind: "pay", expires_at: Date.now() + 60_000 }} />)
    act(() => { button(el, "Pay").click(); button(el, "Pay").click(); button(el, "Not now").click() })
    expect(outbound.filter((m) => m.type === "confirm.answer")).toEqual([{ type: "confirm.answer", id: "c-pay", yes: true }])
  })

  it("keeps identical changes as separate rows as some are undone", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    const trash = (activity: string) => ({ app: "Finder", text: "Moved 1 file to Trash", activity })
    const { el, render } = mount(<ReviewCard run={{ ...run, state: "done", changes: [{ app: "Notes", text: "Saved a note", activity: "a0" }, trash("a1"), trash("a2")] }} />)
    expect(el.querySelectorAll("li")).toHaveLength(3)
    render(<ReviewCard run={{ ...run, state: "done", changes: [trash("a2")] }} />)
    expect(el.querySelectorAll("li")).toHaveLength(1)
    expect(error.mock.calls.flat().join(" ")).not.toContain("same key")
    error.mockRestore()
  })
})
