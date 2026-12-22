// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { Inbound, Outbound, Settings } from "@/bridge/types"
import { TooltipProvider } from "@/components/ui/tooltip"
import { RemyProvider } from "@/state"
import { MockWork } from "@/work/mock"
import { WorkProvider, WorkStore } from "@/work/store"
import { Route } from "./route"
import { NextShell } from "./shell"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate
vi.mock("@/lib/dither", () => ({ useDither: () => false }))
vi.mock("@/components/details", () => ({ DetailHost: () => null }))
vi.mock("@/views/home", () => ({ Home: ({ ask }: Record<string, React.ReactNode>) => <>{ask}</> }))
vi.mock("@/views/inbox", () => ({ Inbox: () => null }))
const told = vi.hoisted(() => vi.fn())
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: told }), Toaster: () => null }))

let root: Root | undefined
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ""; told.mockClear() })

const settings: Settings = { appOnly: true, talk: true, hotkey: "", apps: [] }
async function open() {
  const sent: Outbound[] = [], listeners = new Set<(message: Inbound) => void>(), route = new Route()
  const client = new RemyClient({ send: (message) => { sent.push(message) }, subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener) } })
  client.start()
  const el = document.body.appendChild(document.createElement("div"))
  root = createRoot(el)
  await act(async () => {
    root!.render(<TooltipProvider><RemyProvider client={client}><WorkProvider store={new WorkStore(new MockWork("live"), () => {})}><NextShell native route={route} /></WorkProvider></RemyProvider></TooltipProvider>)
    await vi.dynamicImportSettled()
  })
  const push = (message: Inbound) => act(async () => listeners.forEach((listener) => listener(message)))
  const button = (name: string) => el.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)
  await push({ type: "connection", state: "online" })
  return { el, sent, route, push, button }
}

it("has a talk button only where the Mac and the brain take speech", async () => {
  const { sent, push, button } = await open()
  await push({ type: "settings", settings: { ...settings, talk: undefined } })
  expect(button("Talk to Remy")).toBeNull()
  await push({ type: "settings", settings })
  await act(async () => button("Talk to Remy")!.click())
  expect(sent.at(-1)).toMatchObject({ type: "voice.start" })
})

it("shows the open microphone on every area, and closes it from any of them", async () => {
  const { el, sent, route, push, button } = await open()
  await push({ type: "settings", settings })
  expect(button("Close microphone")).toBeNull()
  await push({ type: "voice", state: "listening", partial: "" })
  const open_ = () => el.querySelector('[aria-label="Microphone open"]')
  for (const area of ["home", "code", "bots", "mail", "calendar", "contacts", "notes", "devices", "settings"] as const) {
    await act(async () => { route.go({ area }); await vi.dynamicImportSettled() })
    expect(open_()?.textContent, area).toBe("Listening")
  }
  await push({ type: "voice", state: "listening", partial: "Move my dentist appointment to the first free morning next week" })
  expect(open_()!.textContent).toMatch(/^….*free morning next week$/)
  await push({ type: "voice", state: "speaking", partial: "" })
  expect(open_()!.textContent).toBe("Speaking")
  await push({ type: "connection", state: "offline" })
  await act(async () => button("Close microphone")!.click())
  expect(sent.at(-1)).toMatchObject({ type: "voice.stop" })
  await push({ type: "voice", state: "standby" })
  expect(open_()).toBeNull()
}, 30_000)

it("says why the microphone didn't open", async () => {
  const { sent, push, button } = await open()
  await push({ type: "settings", settings })
  await act(async () => button("Talk to Remy")!.click())
  await push({ type: "error", id: (sent.at(-1) as { id: string }).id, error: "Allow Remy to use the microphone." })
  expect(told).toHaveBeenCalledExactlyOnceWith("Allow Remy to use the microphone.")
})
