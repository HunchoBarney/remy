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

function setup(previouslyConnected = false) {
  let receive: (message: Inbound) => void = () => {}
  const sent: Outbound[] = []
  const client = new RemyClient({ send: (m) => sent.push(m), subscribe: (listener) => { receive = listener; return () => {} } })
  client.start()
  const scans = () => sent.filter((m) => m.type === "tv.scan")
  if (previouslyConnected) {
    client.scanTv()
    const id = scans().at(-1)!.id
    receive({ type: "tv.found", id, tvs: [tv], done: true })
    receive({ type: "tv.pairing", id, host: tv.host, state: "connected" })
    expect(client.state.tv.pairing?.state).toBe("connected")
  }
  const el = document.createElement("div")
  document.body.append(el)
  const root = createRoot(el)
  const onDone = vi.fn()
  act(() => root.render(<MotionConfig reducedMotion="always"><RemyProvider client={client}><TVSetup onDone={onDone} /></RemyProvider></MotionConfig>))
  unmounts.push(() => { act(() => root.unmount()); client.dispose(); el.remove() })
  const push = (message: Inbound) => act(() => receive(message))
  const scan = scans().at(-1)!
  const pairs = () => sent.filter((m) => m.type === "tv.pair")
  const codes = () => sent.filter((m) => m.type === "tv.code")
  return { el, push, scan, scans, pairs, codes, client, onDone }
}

describe("TV setup", () => {
  it("keeps the sole TV retained at timeout selectable without pairing until pressed", () => {
    const { el, push, scan, pairs, client } = setup()
    push({ type: "ok", id: scan.id })
    push({ type: "tv.found", id: scan.id, tvs: [tv], done: false })
    expect(pairs()).toHaveLength(0)
    push({ type: "tv.found", id: scan.id, tvs: [tv], done: true })
    expect(pairs()).toHaveLength(0)
    expect(client.state.tv).toMatchObject({ scanning: false, pairing: null })
    expect(el.querySelector('[aria-label="Searching"]')).toBeNull()
    const row = el.querySelector<HTMLElement>('[aria-label="Living Room, 10.0.0.20"]')!
    act(() => row.click())
    expect(pairs()).toEqual([{ type: "tv.pair", id: expect.any(String), host: tv.host, name: tv.name }])
    expect(el.textContent).toContain("Connecting")
  })

  it("doesn't treat a previous pairing of the same TV as a choice in a new scan", () => {
    const { el, push, scan, pairs } = setup(true)
    push({ type: "tv.found", id: scan.id, tvs: [tv], done: false })
    push({ type: "tv.found", id: scan.id, tvs: [tv], done: true })
    expect(pairs()).toHaveLength(0)
    expect(el.querySelector('[aria-label="Living Room, 10.0.0.20"]')).not.toBeNull()
  })

  it("ignores a queued connection from the previous attempt after the new scan starts", () => {
    vi.useFakeTimers()
    const { el, push, scan, pairs, onDone } = setup()
    push({ type: "tv.pairing", id: "old", host: tv.host, state: "connected" })
    push({ type: "ok", id: scan.id })
    push({ type: "tv.found", id: scan.id, tvs: [tv], done: false })
    push({ type: "tv.found", id: scan.id, tvs: [tv], done: true })
    act(() => vi.advanceTimersByTime(2_000))
    expect(el.textContent).not.toMatch(/Connected|Done/)
    expect(onDone).not.toHaveBeenCalled()
    expect(pairs()).toHaveLength(0)
    const row = el.querySelector<HTMLElement>('[aria-label="Living Room, 10.0.0.20"]')!
    act(() => row.click())
    expect(pairs()).toHaveLength(1)
  })

  it.each([false, true])("ignores a previous scan's terminal list and pairing even if the new scan was acknowledged: %s", (acknowledged) => {
    vi.useFakeTimers()
    const { el, push, client, scan, pairs, onDone } = setup()
    if (acknowledged) push({ type: "ok", id: scan.id })
    push({ type: "tv.found", id: "old", tvs: [tv], done: true })
    push({ type: "tv.pairing", id: "old", host: tv.host, state: "connecting" })
    push({ type: "tv.pairing", id: "old", host: tv.host, state: "connected" })
    expect(client.state.tv).toEqual({ found: [], scanning: true, pairing: null })
    if (!acknowledged) push({ type: "ok", id: scan.id })
    push({ type: "tv.found", id: scan.id, tvs: [tv], done: false })
    push({ type: "tv.found", id: scan.id, tvs: [tv], done: true })
    act(() => vi.advanceTimersByTime(2_000))
    expect(el.textContent).not.toMatch(/Connected|Done/)
    expect(onDone).not.toHaveBeenCalled()
    expect(pairs()).toHaveLength(0)
    act(() => el.querySelector<HTMLElement>('[aria-label="Living Room, 10.0.0.20"]')!.click())
    expect(pairs()).toHaveLength(1)
  })

  it("still follows an explicit row choice while the search is in progress", () => {
    const { el, push, scan, pairs } = setup()
    push({ type: "tv.found", id: scan.id, tvs: [tv], done: false })
    act(() => el.querySelector<HTMLElement>('[aria-label="Living Room, 10.0.0.20"]')!.click())
    push({ type: "tv.pairing", id: scan.id, host: tv.host, state: "connected" })
    expect(el.textContent).not.toContain("Connected")
    push({ type: "tv.pairing", id: pairs()[0].id, host: tv.host, state: "waiting_for_allow" })
    expect(el.textContent).toContain("Waiting for OK on the TV")
    expect(pairs()).toHaveLength(1)
  })

  it("follows timely automatic pairing from the Mac without requesting a second attempt", () => {
    const { el, push, scan, pairs } = setup()
    push({ type: "ok", id: scan.id })
    push({ type: "tv.found", id: scan.id, tvs: [tv], done: true })
    push({ type: "tv.pairing", id: scan.id, host: tv.host, state: "connecting" })
    expect(el.textContent).toContain("Connecting")
    push({ type: "tv.pairing", id: scan.id, host: tv.host, state: "waiting_for_allow" })
    expect(el.textContent).toContain("Waiting for OK on the TV")
    expect(pairs()).toHaveLength(0)
  })

  it("offers retry without pairing again when the TV code expired just before submission", () => {
    vi.useFakeTimers()
    const { el, push, scan, pairs, codes, onDone } = setup()
    push({ type: "tv.found", id: scan.id, tvs: [{ ...tv, brand: "google_tv" }], done: true })
    push({ type: "tv.pairing", id: scan.id, host: tv.host, state: "needs_code", length: 6 })
    const input = el.querySelector<HTMLInputElement>('[aria-label="Code"]')!
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "A1B2C3")
      input.dispatchEvent(new Event("input", { bubbles: true }))
    })
    expect(codes()).toHaveLength(1)
    const { id } = codes()[0]
    const failure = { type: "tv.pairing", host: tv.host, state: "failed", message: "Code expired." } as const
    push({ ...failure, id: scan.id })
    push({ type: "ok", id })
    expect(el.textContent).toContain("Connecting")
    push({ ...failure, id })
    act(() => vi.advanceTimersByTime(20_000))
    expect(el.textContent).toContain("Code expired.")
    expect(el.textContent).toContain("Try again")
    expect(onDone).not.toHaveBeenCalled()
    expect(pairs()).toHaveLength(0)
    expect(codes()).toHaveLength(1)
  })

  it("never pairs after an empty scan, multiple results or disabled control", () => {
    const { el, push, scan, scans, pairs } = setup()
    push({ type: "ok", id: scan.id })
    push({ type: "tv.found", id: scan.id, tvs: [], done: true })
    expect(el.textContent).toContain("No TV found")
    act(() => el.querySelector("button")!.click())
    push({ type: "tv.found", id: scans().at(-1)!.id, tvs: [tv, { name: "Bedroom", host: "10.0.0.21" }], done: true })
    expect(el.querySelectorAll('[aria-label="TVs"] [role=button]')).toHaveLength(2)
    expect(pairs()).toHaveLength(0)
    const off = setup()
    off.push({ type: "error", id: off.scan.id, error: "TV control is off on this Mac." })
    expect(off.el.textContent).toContain("TV control is off on this Mac.")
    expect(off.pairs()).toHaveLength(0)
  })
})
