// @vitest-environment happy-dom
import { act, type ReactNode } from "react"
import { MotionGlobalConfig } from "motion/react"
import { createRoot } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { Inbound, Outbound } from "@/bridge/types"
import { Composer } from "@/components/composer"
import { StatusLine } from "@/components/status-line"
import { TooltipProvider } from "@/components/ui/tooltip"
import { RemyProvider } from "@/state"
import { Chat } from "./chat"
import { Home } from "./home"
import { SettingsView } from "./settings"

MotionGlobalConfig.skipAnimations = true
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const legacy = {
  hotkey: "⌃⌥Space",
  wake: { on: true }, floating: true, menu_events: true,
  eyes: { on: true, calibrated: true, camera: "allowed" },
  alerts: { notify: true, speak: true, quiet_nights: true, permission: "ask", focus_readable: true },
  apps: ["Microphone", "Accessibility", "Screen Recording", "Automation", "Location", "Calendar", "Reminders"].map((app) => ({ app, granted: false })),
} as const
const settings = { ...legacy, appOnly: true }

const unmounts: (() => void)[] = []
afterEach(() => {
  unmounts.splice(0).forEach((u) => u())
  vi.unstubAllGlobals()
})

function mount(node: ReactNode) {
  let receive: (m: Inbound) => void = () => {}
  const sent: Outbound[] = []
  const client = new RemyClient({ send: (m) => sent.push(m), subscribe: (l) => { receive = l; return () => {} } })
  client.start()
  const el = document.createElement("div")
  document.body.append(el)
  const root = createRoot(el)
  act(() => root.render(<TooltipProvider><RemyProvider client={client}>{node}</RemyProvider></TooltipProvider>))
  unmounts.push(() => { act(() => root.unmount()); el.remove(); client.dispose() })
  return { el, sent, push: (m: Inbound) => act(() => receive(m)) }
}

describe("App-only Home", () => {
  it("starts without Talk or listening even before settings, and an old snapshot can't restore them", () => {
    vi.stubGlobal("remyAppOnly", true)
    const { el, push } = mount(<><Composer /><StatusLine onApps={() => {}} /></>)
    expect(el.querySelector('[aria-label="Talk to Remy"]')).toBeNull()
    push({ type: "settings", settings: legacy })
    push({ type: "connection", state: "online" })
    push({ type: "voice", state: "listening", partial: "Old preview" })
    expect(el.querySelector("textarea")!.readOnly).toBe(false)
    expect(el.textContent).not.toMatch(/listening/i)
    expect(el.textContent).toContain("Online")
    expect(el.querySelector('[aria-label="Pause Remy"]')).not.toBeNull()
  })

  it("clears a legacy voice preview, keeps typing available and omits generic starters", () => {
    const { el, push } = mount(<Home go={() => {}} />)
    push({ type: "settings", settings: legacy })
    expect(el.querySelector('[aria-label="Talk to Remy"]')).not.toBeNull()
    push({ type: "voice", state: "listening", partial: "Old preview" })
    push({ type: "settings", settings })
    push({ type: "agenda", items: [] })
    push({ type: "tasks", tasks: [], lists: [] })
    const field = el.querySelector("textarea")!
    expect(field.readOnly).toBe(false)
    expect(field.value).toBe("")
    expect(el.querySelector('[aria-label="Talk to Remy"]')).toBeNull()
    act(() => field.click())
    expect(document.body.textContent).not.toMatch(/Hey Remy|Tidy my windows|call Mom|focus timer/i)
  })

  it("talks from the composer once the Mac says it can: the open microphone always shows, typing still works, and one press closes it", () => {
    const { el, sent, push } = mount(<><Composer /><StatusLine onApps={() => {}} /></>)
    push({ type: "connection", state: "online" })
    push({ type: "settings", settings: { ...settings, talk: true } })
    const button = (label: string) => el.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)
    act(() => button("Talk to Remy")!.click())
    expect(sent.at(-1)!.type).toBe("voice.start")
    for (const [state, label] of [["listening", "Listening"], ["thinking", "Thinking"], ["speaking", "Speaking"]] as const) {
      push({ type: "voice", state })
      expect(button("Stop talking")!.getAttribute("aria-pressed")).toBe("true")
      expect(el.querySelector(".relative")!.textContent).toContain(label)
    }
    push({ type: "voice", state: "listening", partial: "What's on tomorrow" })
    expect(el.textContent).toContain("What's on tomorrow")
    const field = el.querySelector("textarea")!
    expect([field.readOnly, field.value]).toEqual([false, ""])
    act(() => button("Stop talking")!.click())
    expect(sent.at(-1)!.type).toBe("voice.stop")
    push({ type: "voice", state: "standby", error: "Remy's voice dropped." })
    expect(button("Talk to Remy")!.getAttribute("aria-pressed")).toBe("false")
    expect(el.textContent).toContain("Remy's voice dropped.")
    push({ type: "voice", state: "listening" })
    push({ type: "settings", settings })
    expect(button("Talk to Remy") ?? button("Stop talking")).toBeNull()
    expect(el.textContent).not.toMatch(/listening/i)
  })

  it("turns Hey Remy on only from its own switch, and says while it listens", () => {
    const { el, sent, push } = mount(<><SettingsView section="voice" /><StatusLine onApps={() => {}} /></>)
    push({ type: "connection", state: "online" })
    push({ type: "settings", settings: { ...settings, talk: true, wake: { on: false } } })
    const listen = () => el.querySelector<HTMLButtonElement>('[aria-label="Listen for “Hey Remy”"]')!
    expect(listen().getAttribute("aria-checked")).toBe("false")
    expect(el.textContent).toContain("Online")
    expect(el.textContent).not.toContain("Opens this window from any app")
    act(() => listen().click())
    expect(sent.find((m) => m.type === "wake.settings")).toMatchObject({ on: true })
    push({ type: "settings", settings: { ...settings, talk: true, wake: { on: true, listening: false } } })
    expect(el.textContent, "on, but the microphone isn't open").not.toContain("Listening for you")
    push({ type: "settings", settings: { ...settings, talk: true, wake: { on: true, listening: true } } })
    expect(el.textContent).toContain("Listening for you")
    push({ type: "settings", settings: { ...settings, wake: { on: true } } })
    expect(el.textContent).not.toMatch(/Hey Remy|Listening/)
  })

  it("shows the card a spoken request waits on beside the conversation, for the tap only it takes", () => {
    const { el, sent, push } = mount(<Chat />)
    push({ type: "connection", state: "online" })
    push({ type: "confirm", id: "c1", prompt: "Send it to Sam?", kind: "send", expires_at: Date.now() + 60_000 })
    push({ type: "settings", settings })
    expect(el.textContent).not.toContain("Send it to Sam?")
    push({ type: "settings", settings: { ...settings, talk: true } })
    expect(el.textContent).toContain("Send it to Sam?")
    act(() => [...el.querySelectorAll("button")].find((b) => b.textContent?.startsWith("Send"))!.click())
    expect(sent.find((m) => m.type === "confirm.answer")).toMatchObject({ id: "c1", yes: true })
  })

  it("omits empty Suggestions and keeps real history draft-only", () => {
    const { el, sent, push } = mount(<Composer autoFocus />)
    push({ type: "settings", settings })
    const suggestions = () => el.querySelector('[aria-label="Suggestions"]')
    expect(suggestions()).toBeNull()
    const text = "What changed today?"
    push({ type: "turn", turn: { id: "t", conversation: "c", who: "you", via: "typed", at: 1, text } })
    act(() => { suggestions()!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })) })
    const items = document.querySelectorAll<HTMLElement>('[role="menuitem"]')
    expect([...items].map((item) => item.textContent)).toEqual([text])
    act(() => items[0].click())
    expect(el.querySelector("textarea")!.value).toBe(text)
    expect(sent.some((m) => m.type === "request")).toBe(false)
    push({ type: "history.deleted", turns: ["t"] })
    expect(suggestions()).toBeNull()
  })

  it("does not reopen Voice via a stale settings link or expose hands-free controls in General", () => {
    const { el, push } = mount(<SettingsView section="voice" />)
    push({ type: "settings", settings })
    expect(el.textContent).not.toMatch(/Voice|Hey Remy|Microphone/)
    act(() => [...el.querySelectorAll("button")].find((b) => b.textContent === "General")!.click())
    expect(el.textContent).toContain("Open at login")
    expect(el.textContent).not.toMatch(/Show Remy on screen|menu bar|Notify me|out loud|Use my eyes|Calibrate/)
  })

  it("offers only Calendar and Reminders, and asks only on explicit clicks", () => {
    const { el, sent, push } = mount(<SettingsView section="permissions" />)
    push({ type: "settings", settings })
    const requests = () => sent.filter((m) => m.type === "permission.request").map((m) => m.app)
    expect(requests()).toEqual([])
    const allow = [...el.querySelectorAll("button")].filter((b) => b.textContent === "Allow…")
    expect(allow).toHaveLength(2)
    act(() => allow[0].click())
    expect(requests()).toEqual(["Calendar"])
    act(() => allow[1].click())
    expect(requests()).toEqual(["Calendar", "Reminders"])
  })
})
