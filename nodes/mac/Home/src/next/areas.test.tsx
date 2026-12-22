// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { Inbound } from "@/bridge/types"
import { TooltipProvider } from "@/components/ui/tooltip"
import { RemyProvider } from "@/state"
import { MockWork } from "@/work/mock"
import { WorkProvider, WorkStore } from "@/work/store"
import { Devices } from "./device"
import { People } from "./person"
import { Route } from "./route"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate
let root: Root | undefined
let source = new MockWork("live")
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ""; vi.useRealTimers(); source = new MockWork("live") })

async function open(Area: typeof People, ...messages: object[]) {
  let push: (message: Inbound) => void = () => {}
  const client = new RemyClient({ send: vi.fn(), subscribe: (l) => { push = l; return () => {} } })
  client.start()
  const el = document.body.appendChild(document.createElement("div"))
  root = createRoot(el)
  await act(async () => root!.render(<TooltipProvider><RemyProvider client={client}><WorkProvider store={new WorkStore(source)}><Area route={new Route()} /></WorkProvider></RemyProvider></TooltipProvider>))
  await act(async () => { for (const message of [{ type: "connection", state: "online" }, ...messages]) push(message as Inbound) })
  return { el, client, part: (title: string) => el.querySelector(`section[aria-label="${title}"]`)?.textContent }
}

it("finds what someone needs by the address they wrote from, whatever he calls them", async () => {
  const { client, el, part } = await open(People,
    { type: "apps", apps: [{ slug: "gmail", name: "Gmail", status: "connected" }] },
    { type: "feed", items: [{ id: "f1", app: "gmail", kind: "reply", from: { name: "Linda Kang", handle: "linda@example.com" }, title: "Dinner on Sunday?", at: Date.now() }] })
  vi.spyOn(client.contacts, "snapshot").mockReturnValue({ ...client.contacts.snapshot(), status: "ready", mac: [{ id: "m", name: "O'Mum", organization: "", emails: ["Linda@example.com"], phones: [] }] })
  await act(async () => client.contacts.pin("mac:m"))
  expect(el.querySelector("h2")?.textContent).toBe("O'Mum")
  expect(part("Needs you")).toContain("Dinner on Sunday?")
})

it("lists under a computer only the projects and work that are on it", async () => {
  const { el, part } = await open(Devices, { type: "devices", devices: [{ id: "mac", kind: "mac", name: "Mac", online: true, this: true }, { id: "pc", kind: "windows", name: "PC", online: true }] })
  expect(part("Projects")).toContain("gaze-voice")
  expect(part("Coding")).toContain("Reconnect at once")
  await act(async () => [...el.querySelectorAll("nav button")].find((b) => b.textContent!.includes("PC"))!.dispatchEvent(new MouseEvent("click", { bubbles: true })))
  await vi.waitFor(() => expect(part("Projects")).toBe("ProjectsremyC:\\Code\\remymain"))
  expect(part("Coding")).toBeUndefined()
})

it("adds a PC that only codes: a code that renews itself, then the PC, then it is gone again", async () => {
  vi.useFakeTimers()
  const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
  const { el, part } = await open(Devices, { type: "features", types: ["devices.link"] }, { type: "devices", devices: [{ id: "mac", kind: "mac", name: "Mac", online: true, this: true }] })
  const press = (name: string) => act(async () => { [...el.querySelectorAll("button")].find((b) => b.textContent!.trim().startsWith(name))!.click() })
  const codes = vi.spyOn(source, "invite")
  codes.mockRejectedValueOnce(new Error("Too many codes for now. Try again in an hour."))
  await press("Add a device")
  expect(part("What are you adding?")).toMatch(/A phone, Mac or PC with Remy.+A PC that only codes/)
  expect(codes, "no code before he says which").not.toHaveBeenCalled()
  await press("A PC that only codes")
  expect(part("Code"), "one code at a time").toBeUndefined()
  expect(part("A PC that only codes")).toContain("Too many codes for now. Try again in an hour.")
  await press("Try again")
  await pass(1180)
  expect(part("A PC that only codes")).toMatch(/PowerShell.+irm https:\/\/brain\.remy\.example\/pc \| iex.+K7Q2-XPM4-9TRD(10:00|9:59) left/)
  await pass(300_000)
  expect(el.querySelector("[role=timer]")?.textContent).toMatch(/^(5:00|4:59) left$/)
  expect(codes).toHaveBeenCalledTimes(2)
  source.joins = 10_000
  // A second at a time around the end, as it is on screen.
  await pass(298_000)
  for (let i = 0; i < 4; i++) await pass(1000)
  expect(codes).toHaveBeenCalledTimes(3)
  await pass(10_000)
  expect([...el.querySelectorAll("h2")].map((h) => h.textContent)).toContain("KARANVIR-PC")
  expect(el.querySelector("[aria-current=true]")?.textContent).toBe("KARANVIR-PCSetting up")
  await pass(10_000)
  expect(part("What it does")).toContain("Coding with CodexUp to 4 tasks at once")
  await press("Remove…")
  await press("Remove")
  await pass(1000)
  expect(el.querySelector("nav")?.textContent).not.toContain("KARANVIR-PC")
})

it("shows a PC that has Remy and codes as one device, and stops its coding before it takes it away", async () => {
  vi.useFakeTimers()
  const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
  const pc = { id: "pc", kind: "windows" as const, name: "Karanvir's PC", linked_at: 1 }
  const { el, client, part } = await open(Devices, { type: "features", types: ["devices.link"] }, { type: "devices", devices: [
    { id: "mac", kind: "mac", name: "Mac", online: true, this: true },
    { ...pc, id: "old", computer: "studio-pc", online: false },
    { ...pc, computer: "studio-pc", online: true },
    { ...pc, id: "other", computer: "DEN-PC", online: true },
  ] })
  const rows = () => [...el.querySelectorAll("nav button")].map((b) => b.textContent)
  const press = (name: string) => act(async () => { [...el.querySelectorAll("button")].find((b) => b.textContent!.trim().startsWith(name))!.click() })
  expect(rows()).toEqual(["This MacOnline", "Karanvir's PCAsleep", "Karanvir's PCReady to code", "Karanvir's PCOnline"])
  expect(el.querySelector("aside p")?.textContent).toBe("3 of 4 online")
  await act(async () => { el.querySelectorAll<HTMLElement>("nav button")[2].click() })
  await pass(500)
  expect(part("What it does")).toContain("Coding with Codex")
  expect(part("This home")).toMatch(/Codes since .+Stop coding…Added .+Remove…/)
  const sent = vi.spyOn(client, "send")
  const left = vi.spyOn(source, "run")
  left.mockRejectedValueOnce(new Error("Remy is offline."))
  await press("Remove…")
  expect(part("This home")).toContain("It stops coding too.")
  await press("Remove")
  await pass(1000)
  expect(sent, "it stays while its coding couldn't be stopped").not.toHaveBeenCalledWith(expect.objectContaining({ type: "device.remove" }), "devices")
  await press("Remove")
  await pass(1000)
  expect(left).toHaveBeenLastCalledWith({ type: "computer.remove", computer: "rnr_studio" })
  expect(sent).toHaveBeenCalledWith({ type: "device.remove", device: "pc" }, "devices")
})

it("shows nothing of it to a brain that can't add computers", async () => {
  const work = { ...source.read(), computers: [], adds: false }
  vi.spyOn(source, "read").mockReturnValue(work)
  const { el, part } = await open(Devices, { type: "features", types: ["devices.link"] }, { type: "devices", devices: [{ id: "mac", kind: "mac", name: "Mac", online: true, this: true }] })
  await act(async () => { [...el.querySelectorAll("button")].find((b) => b.textContent!.trim() === "Add a device")!.click() })
  expect([...el.querySelectorAll("h2")].map((h) => h.textContent)).toContain("Add a device")
  expect(part("A PC that only codes")).toBeUndefined()
})
