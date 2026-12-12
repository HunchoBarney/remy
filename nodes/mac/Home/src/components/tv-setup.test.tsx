// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { MotionConfig } from "motion/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { Inbound, Outbound, Tv } from "@/bridge/types"
import { RemyProvider } from "@/state"
import { TVSetup } from "./tv-setup"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate

const tv: Tv = { host: "10.0.0.20", name: "Living Room", brand: "fire_tv" }
const unmounts: (() => void)[] = []
afterEach(() => {
  unmounts.splice(0).forEach((unmount) => unmount())
  vi.useRealTimers()
})

function setup(previous: Inbound[] = []) {
  let receive: (message: Inbound) => void = () => {}
  const sent: Outbound[] = []
  const client = new RemyClient({ send: (m) => sent.push(m), subscribe: (listener) => { receive = listener; return () => {} } })
  client.start()
  previous.forEach(receive)
  const el = document.createElement("div")
  document.body.append(el)
  const root = createRoot(el)
  const onDone = vi.fn()
  act(() => root.render(<MotionConfig reducedMotion="always"><RemyProvider client={client}><TVSetup onDone={onDone} /></RemyProvider></MotionConfig>))
  unmounts.push(() => { act(() => root.unmount()); client.dispose(); el.remove() })
  const push = (message: Inbound) => act(() => receive(message))
  const scan = sent.find((m) => m.type === "tv.scan")!
  const pairs = () => sent.filter((m) => m.type === "tv.pair")
  return { el, push, scan, pairs, client, onDone }
}

describe("TV setup", () => {
  it("keeps the sole TV retained at timeout selectable without pairing until pressed", () => {
    const { el, push, scan, pairs, client } = setup()
    push({ type: "ok", id: scan.id })
    push({ type: "tv.found", tvs: [tv], done: false })
    expect(pairs()).toHaveLength(0)
    push({ type: "tv.found", tvs: [tv], done: true })
    expect(pairs()).toHaveLength(0)
    expect(client.state.tv).toMatchObject({ scanning: false, pairing: null })
    expect(el.querySelector('[aria-label="Searching"]')).toBeNull()
    const row = el.querySelector<HTMLElement>('[aria-label="Living Room, 10.0.0.20"]')!
    act(() => row.click())
    expect(pairs()).toEqual([{ type: "tv.pair", id: expect.any(String), host: tv.host, name: tv.name }])
    expect(el.textContent).toContain("Connecting")
  })

  it("doesn't treat a previous pairing of the same TV as a choice in a new scan", () => {
    const { el, push, pairs } = setup([
      { type: "tv.found", tvs: [tv], done: true },
      { type: "tv.pairing", host: tv.host, state: "connected" },
    ])
    push({ type: "tv.found", tvs: [tv], done: false })
    push({ type: "tv.found", tvs: [tv], done: true })
    expect(pairs()).toHaveLength(0)
    expect(el.querySelector('[aria-label="Living Room, 10.0.0.20"]')).not.toBeNull()
  })

  it("ignores a queued connection from the previous attempt after the new scan starts", () => {
    vi.useFakeTimers()
    const { el, push, scan, pairs, onDone } = setup()
    push({ type: "tv.pairing", host: tv.host, state: "connected" })
    push({ type: "ok", id: scan.id })
    push({ type: "tv.found", tvs: [tv], done: false })
    push({ type: "tv.found", tvs: [tv], done: true })
    act(() => vi.advanceTimersByTime(2_000))
    expect(el.textContent).not.toMatch(/Connected|Done/)
    expect(onDone).not.toHaveBeenCalled()
    expect(pairs()).toHaveLength(0)
    const row = el.querySelector<HTMLElement>('[aria-label="Living Room, 10.0.0.20"]')!
    act(() => row.click())
    expect(pairs()).toHaveLength(1)
  })

  it("still follows an explicit row choice while the search is in progress", () => {
    const { el, push, pairs } = setup()
    push({ type: "tv.found", tvs: [tv], done: false })
    act(() => el.querySelector<HTMLElement>('[aria-label="Living Room, 10.0.0.20"]')!.click())
    push({ type: "tv.pairing", host: tv.host, state: "waiting_for_allow" })
    expect(el.textContent).toContain("Waiting for OK on the TV")
    expect(pairs()).toHaveLength(1)
  })

  it("follows timely automatic pairing from the Mac without requesting a second attempt", () => {
    const { el, push, scan, pairs } = setup()
    push({ type: "ok", id: scan.id })
    push({ type: "tv.found", tvs: [tv], done: true })
    push({ type: "tv.pairing", host: tv.host, state: "connecting" })
    expect(el.textContent).toContain("Connecting")
    push({ type: "tv.pairing", host: tv.host, state: "waiting_for_allow" })
    expect(el.textContent).toContain("Waiting for OK on the TV")
    expect(pairs()).toHaveLength(0)
  })

  it("never pairs after an empty scan, multiple results or disabled control", () => {
    const { el, push, scan, pairs } = setup()
    push({ type: "ok", id: scan.id })
    push({ type: "tv.found", tvs: [], done: true })
    expect(el.textContent).toContain("No TV found")
    act(() => el.querySelector("button")!.click())
    push({ type: "tv.found", tvs: [tv, { name: "Bedroom", host: "10.0.0.21" }], done: true })
    expect(el.querySelectorAll('[aria-label="TVs"] [role=button]')).toHaveLength(2)
    expect(pairs()).toHaveLength(0)
    const off = setup()
    off.push({ type: "error", id: off.scan.id, error: "TV control is off on this Mac." })
    expect(off.el.textContent).toContain("TV control is off on this Mac.")
    expect(off.pairs()).toHaveLength(0)
  })
})
