// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { Inbound } from "@/bridge/types"
import { TooltipProvider } from "@/components/ui/tooltip"
import { RemyProvider } from "@/state"
import { task } from "@/work/from-core"
import { MockWork } from "@/work/mock"
import { WorkProvider, WorkStore } from "@/work/store"
import { Bar } from "./bar"
import { Issues } from "./code/issues"
import { Devices } from "./device"
import { People } from "./person"
import { addDevice, Route } from "./route"
import { Settings } from "./settings"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate
let root: Root | undefined
let source = new MockWork("live")
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ""; vi.useRealTimers(); source = new MockWork("live") })

let push: (message: Inbound) => void = () => {}
async function open(Area: typeof People, ...messages: object[]) {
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
  await act(async () => client.contacts.set({ status: "ready", mac: [{ id: "m", name: "O'Mum", organization: "", emails: ["Linda@example.com"], phones: [] }] }))
  expect(el.querySelector("h2")?.textContent).toBe("O'Mum")
  expect(part("Needs you")).toContain("Dinner on Sunday?")
})

it("opens Add a device from another screen, and goes back to the list", async () => {
  const route = new Route(addDevice)
  const { el } = await open(() => <Devices route={route} />, { type: "features", types: ["devices.link"] }, { type: "devices", devices: [{ id: "mac", kind: "mac", name: "Mac", online: true, this: true }] })
  await act(async () => route.go(addDevice))
  const add = [...el.querySelectorAll("button")].find((b) => b.textContent!.includes("Add a device"))!
  expect(add.disabled).toBe(true)
  await act(async () => el.querySelector<HTMLElement>("nav button")!.click())
  expect(route.read()).toEqual({ area: "devices" })
  expect(add.disabled).toBe(false)
})

it("lists under a computer only the projects and work that are on it", async () => {
  const work = source.read()
  const mac = { folder: "f1", name: "gaze-voice" }, pc = { folder: "f1", name: "Remy source" }
  vi.spyOn(source, "read").mockReturnValue({
    ...work,
    codingDevices: {
      dev_mac: { kind: "mac", online: true, engines: ["codex"], parallel: 2, folders: [mac] },
      dev_pc: { kind: "pc", online: true, engines: ["codex"], parallel: 1, folders: [pc] },
    },
    projects: work.projects.map((p) => p.id === "gaze" ? { ...p, folders: [{ ...mac, runner: "dev_mac" }] } : p.id === "remy" ? { ...p, folders: [{ ...pc, runner: "dev_pc" }] } : p),
  })
  const { el, part } = await open(Devices, { type: "devices", devices: [{ id: "mac", kind: "mac", name: "Mac", online: true, this: true }, { id: "pc", kind: "windows", name: "PC", online: true }] })
  expect(part("Folders")).toBe("Foldersgaze-voice")
  expect(part("Active tasks")).toContain("Reconnect at once")
  await act(async () => [...el.querySelectorAll("nav button")].find((b) => b.textContent!.includes("PC"))!.dispatchEvent(new MouseEvent("click", { bubbles: true })))
  await vi.waitFor(() => expect(part("Folders")).toBe("FoldersRemy sourceremy"))
  expect(part("Active tasks")).toBeUndefined()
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
  const { until } = source.read().invite!
  source.joins = 10_000
  // A second at a time around the end, as it is on screen.
  await pass(298_000)
  for (let i = 0; i < 4; i++) await pass(1000)
  expect(source.read().invite!.until - until).toBeGreaterThan(599_000)
  await pass(10_000)
  expect([...el.querySelectorAll("h2")].map((h) => h.textContent)).toContain("KARANVIR-PC")
  expect(el.querySelector("[aria-current=true]")?.textContent).toBe("KARANVIR-PCSetting up")
  expect(part("Coding")).not.toContain("Wake this PC")
  await pass(10_000)
  expect(part("Coding")).toContain("Tools: CodexUp to 4 tasks at once")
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
    { ...pc, id: "old", computer: "previous-pc", online: false },
    { ...pc, computer: "studio-pc", online: true },
    { ...pc, id: "other", computer: "DEN-PC", online: true },
  ] })
  const rows = () => [...el.querySelectorAll("nav button")].map((b) => b.textContent)
  const press = (name: string) => act(async () => { [...el.querySelectorAll("button")].find((b) => b.textContent!.trim().startsWith(name))!.click() })
  expect(rows()).toEqual(["This MacOnline", "Karanvir's PC (previous-pc)Offline", "Karanvir's PC (studio-pc)Online", "Karanvir's PC (DEN-PC)Online"])
  expect(el.querySelector("aside p")?.textContent).toBe("3 of 4 online")
  await act(async () => { el.querySelectorAll<HTMLElement>("nav button")[2].click() })
  await pass(500)
  expect(part("Coding")).toContain("OnlineTools: Codex")
  expect(part("This home")).toMatch(/Codes since .+Stop coding…Added .+Remove…/)
  const sent = vi.spyOn(client, "send")
  const left = vi.spyOn(source, "run")
  left.mockRejectedValueOnce(new Error("Remy is offline."))
  await press("Remove…")
  expect(part("This home")).toContain("Remove Karanvir's PC (studio-pc)?It stops coding too.")
  await press("Remove")
  await pass(1000)
  expect(sent, "it stays while its coding couldn't be stopped").not.toHaveBeenCalledWith(expect.objectContaining({ type: "device.remove" }), "devices")
  await press("Remove")
  await pass(1000)
  expect(left).toHaveBeenLastCalledWith({ type: "computer.remove", computer: "rnr_studio" })
  expect(sent).toHaveBeenCalledWith({ type: "device.remove", device: "pc" }, "devices")
})

it("holds both removal actions on a missed nickname push without rematching two Windows PCs", async () => {
  const pc = { kind: "windows" as const, computer: "STUDY-PC" }
  const a = { ...pc, id: "older", name: "Office", computer: "OFFICE-PC", online: true, linked_at: 1 }
  const b = { ...pc, id: "newer", name: "Studio", online: false, linked_at: 2 }
  const mac = { id: "here", kind: "mac" as const, this: true, name: "Mac", online: true }
  const work = source.read()
  const runner = { ...work.computers[0], name: pc.computer, engines: ["codex"] }
  vi.spyOn(source, "read").mockReturnValue({ ...work, computers: [
    { ...runner, id: "rnr_one", name: a.computer, online: true, parallel: 1 },
    { ...runner, id: "rnr_two", online: false, parallel: 2 },
  ] })
  const remove = vi.spyOn(source, "run").mockResolvedValue({})
  const { el, client, part } = await open(Devices, { type: "features", types: ["device.nickname"] }, { type: "devices", devices: [{ ...mac, nickname: "Travel" }, a, b] })
  const sent = vi.spyOn(client, "send")
  const id = (type: string) => sent.mock.calls.filter(([m]) => m.type === type).at(-1)![0].id!
  const press = (label: string) => act(async () => { [...el.querySelectorAll("button")].find((button) => button.textContent?.trim() === label)!.click() })
  const choose = (index: number) => act(async () => { el.querySelectorAll<HTMLElement>("nav button")[index].click() })
  const receive = (message: Inbound) => act(async () => { push(message) })

  await choose(2)
  expect(part("Coding")).toContain("Up to 2 tasks")
  await choose(0)
  await press("Edit nickname")
  await act(async () => { [...document.querySelectorAll("button")].find((button) => button.textContent === "Reset nickname")!.click() })
  await receive({ type: "ok", id: id("device.nickname") })
  await choose(2)
  expect(part("Coding")).toContain("Up to 2 tasks")
  expect(part("This home")).toBeUndefined()
  await receive({ type: "error", id: id("devices.list"), error: "unavailable" })
  expect(part("This home")).toBeUndefined()
  await press("Retry")
  expect(part("This home")).toBeUndefined()
  await receive({ type: "devices", id: id("devices.list"), devices: [mac, a, b] })
  await press("Stop coding…")
  expect(part("This home")).toContain("Stop coding on Studio?")
  const renamed = { ...b, name: "Studio East" }
  await receive({ type: "devices", devices: [mac, a, renamed] })
  expect(part("This home")).not.toContain("?")
  await press("Stop coding…")
  expect(part("This home")).toContain("Stop coding on Studio East?")
  await act(async () => { client.loadDevices() })
  expect(part("This home")).toBeUndefined()
  await receive({ type: "devices", id: id("devices.list"), devices: [mac, a, renamed] })
  expect(part("This home")).not.toContain("?")
  expect(remove).not.toHaveBeenCalled()
  await press("Stop coding…")
  await press("Stop coding")
  expect(remove).toHaveBeenCalledTimes(1)
  expect(remove).toHaveBeenCalledWith({ type: "computer.remove", computer: "rnr_two" })
  expect(sent).not.toHaveBeenCalledWith(expect.objectContaining({ type: "device.remove" }), "devices")
})

it.each([1, 2])("keeps two matching installs separate from %i coding connection(s) through reconnect and retry", async (count) => {
  const pc = { kind: "windows" as const, computer: "study-pc" }
  const a = { ...pc, id: "older", name: count === 1 ? "Studio" : "Office", online: true, linked_at: 1 }
  const b = { ...pc, id: "newer", name: "Studio", online: false, linked_at: 2 }
  const mac = { id: "here", kind: "mac" as const, this: true, name: "Mac", online: true }
  const work = source.read()
  const runner = { ...work.computers[0], name: "STUDY-PC", engines: ["codex"] }
  const computers = [{ ...runner, id: "rnr_one", online: true }, { ...runner, id: "rnr_two", online: false }].slice(0, count)
  const read = vi.spyOn(source, "read").mockReturnValue({ ...work, computers })
  const remove = vi.spyOn(source, "run").mockResolvedValue({})
  const { el, client, part } = await open(Devices, { type: "features", types: ["device.nickname"] }, { type: "devices", devices: [{ ...mac, nickname: "Travel" }, a, b] })
  const sent = vi.spyOn(client, "send")
  const id = (type: string) => sent.mock.calls.filter(([m]) => m.type === type).at(-1)![0].id!
  const press = (label: string) => act(async () => { [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === label)!.click() })
  const choose = (index: number) => act(async () => { el.querySelectorAll<HTMLElement>("nav button")[index].click() })
  const receive = (message: Inbound) => act(async () => { push(message) })

  expect(el.querySelectorAll("nav button")).toHaveLength(3 + count)
  await press("Edit nickname")
  await press("Reset nickname")
  await receive({ type: "ok", id: id("device.nickname") })
  await choose(2)
  await receive({ type: "error", id: id("devices.list"), error: "unavailable" })
  await press("Retry")
  await act(async () => {
    read.mockReturnValue({ ...work, computers: computers.map((c) => ({ ...c, online: true })) })
    source.setOffline(false)
  })
  expect(part("This home")).toBeUndefined()
  await receive({ type: "devices", id: id("devices.list"), devices: [mac, a, b] })
  expect(el.querySelectorAll("nav button")).toHaveLength(3 + count)
  expect(part("What it does")).toBeUndefined()
  expect(part("This home")).not.toContain("Stop coding")
  await press("Remove…")
  expect(part("This home")).toContain("Coding connections stay.")
  await press("Remove")
  expect(remove).not.toHaveBeenCalled()
  expect(sent).toHaveBeenCalledWith({ type: "device.remove", device: b.id }, "devices")
  await choose(2 + count)
  const label = el.querySelector("h2")!.textContent
  expect(label).toBe(count === 1 ? "STUDY-PC" : "2 · STUDY-PC")
  await press("Remove…")
  expect(part("This home")).toContain("Remove " + label + "?")
  await press("Remove")
  expect(remove).toHaveBeenCalledTimes(1)
  expect(remove).toHaveBeenCalledWith({ type: "computer.remove", computer: count === 1 ? "rnr_one" : "rnr_two" })
  expect(sent.mock.calls.filter(([m]) => m.type === "device.remove")).toHaveLength(1)
})

it.each(["Stop coding", "Remove"])("requires a new %s confirmation when the raw nickname changes under the same label", async (action) => {
  const pc = { id: "a", kind: "windows" as const, name: "PC", computer: "STUDIO-PC", nickname: "1 · Work", online: true }
  const mac = { id: "b", kind: "mac" as const, name: "Mac", nickname: "Work", this: true }
  const remove = vi.spyOn(source, "run").mockResolvedValue({})
  const { el, client, part } = await open(Devices, { type: "features", types: ["device.nickname"] }, { type: "devices", devices: [pc, mac] })
  const sent = vi.spyOn(client, "send")
  const press = (label: string) => act(async () => { [...el.querySelectorAll("button")].find((button) => button.textContent?.trim() === label)!.click() })
  await press(action + "…")
  expect(part("This home")).toContain("1 · Work?")
  await act(async () => { push({ type: "devices", devices: [{ ...pc, nickname: "Work" }, mac] }) })
  expect(el.querySelector("h2")?.textContent).toBe("1 · Work")
  expect(part("This home")).not.toContain("?")
  expect(remove).not.toHaveBeenCalled()
  await press(action + "…")
  await press(action)
  expect(remove).toHaveBeenCalledTimes(1)
  expect(remove).toHaveBeenCalledWith({ type: "computer.remove", computer: "rnr_studio" })
  expect(sent.mock.calls.filter(([m]) => m.type === "device.remove").map(([m]) => m)).toEqual(action === "Remove" ? [{ type: "device.remove", device: "a" }] : [])
})

it("asks again when the computer behind a question changes, and doesn't take a PC away before it knows if it codes", async () => {
  const pc = { id: "pc", kind: "windows", name: "Karanvir's PC", computer: "STUDIO-PC", online: true, linked_at: 1 }
  const { el, part } = await open(Devices, { type: "features", types: ["devices.link"] }, { type: "devices", devices: [pc] })
  const press = (name: string) => act(async () => { [...el.querySelectorAll("button")].find((b) => b.textContent!.trim().startsWith(name))!.click() })
  const now = (change: object) => act(async () => { const work = { ...source.read(), ...change }; vi.spyOn(source, "read").mockReturnValue(work); source.setOffline(false) })
  const [studio] = source.read().computers
  await vi.waitFor(() => expect(el.querySelectorAll('section[aria-label="This home"]'), "the page it opened with has faded out").toHaveLength(1))
  await press("Stop coding…")
  expect(part("This home")).toContain("Stop coding on Karanvir's PC?")
  await now({ computers: [studio, { ...studio, id: "rnr_new" }] })
  expect(part("This home")).not.toContain("?")
  await press("Remove…")
  await now({ computers: [] })
  expect(part("This home")).toMatch(/^This homeAdded .+Remove…$/)
  await now({ computers: [{ ...studio, kind: "cloud" }] })
  expect(el.querySelectorAll("nav button"), "a rented machine isn't his PC").toHaveLength(2)
  await now({ computers: [studio] })
  await act(async () => push({ type: "devices", devices: [{ id: "mac", kind: "mac", name: "Mac", online: true, this: true }] } as Inbound))
  await act(async () => { [...el.querySelectorAll<HTMLElement>("nav button")].find((b) => b.textContent!.includes("STUDIO-PC"))!.click() })
  await act(async () => push({ type: "devices", devices: [{ id: "mac", kind: "mac", name: "Mac", online: true, this: true }, pc] } as Inbound))
  await now({ computers: [] })
  expect(el.querySelector("[aria-current=true]")?.textContent, "the PC he had open stays open").toBe("Karanvir's PCOnline")
  await now({ computers: [], adds: "soon" })
  await vi.waitFor(() => expect(part("This home")).toBeUndefined())
})

it("keeps the code on screen while the connection is away, and never one that is over", async () => {
  vi.useFakeTimers()
  const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
  const { el, client } = await open(Devices, { type: "features", types: ["devices.link"] }, { type: "devices", devices: [{ id: "mac", kind: "mac", name: "Mac", online: true, this: true }] })
  const press = (name: string) => act(async () => { [...el.querySelectorAll("button")].find((b) => b.textContent!.trim().startsWith(name))!.click() })
  await press("Add a device")
  await press("A PC that only codes")
  await pass(1000)
  await act(async () => { push({ type: "connection", state: "offline" } as Inbound); source.setOffline(true) })
  expect(client.state.connection).toBe("offline")
  await pass(1000)
  expect(el.textContent).toContain("K7Q2-XPM4-9TRD")
  await act(async () => el.querySelector<HTMLElement>("[aria-label='Choose again']")!.click())
  await press("A PC that only codes")
  expect(el.textContent, "it may have been used by now").not.toContain("K7Q2-XPM4-9TRD")
  await pass(600_000)
  expect(el.textContent).not.toContain("K7Q2-XPM4-9TRD")
  await act(async () => { push({ type: "connection", state: "online" } as Inbound); source.setOffline(false) })
  await pass(1000)
  expect(el.textContent).toContain("K7Q2-XPM4-9TRD")
  const { until } = source.read().invite!
  await pass(5000)
  await press("New code")
  await pass(1000)
  expect(source.read().invite!.until).toBeGreaterThan(until)
  const work = { ...source.read(), adds: undefined }
  vi.spyOn(source, "read").mockReturnValue(work)
  await act(async () => source.setOffline(false))
  expect(el.querySelector("h2")?.textContent, "it doesn't turn into the other way").toBe("This Mac")
})

it("leaves the code for a device with Remy on screen when PCs that only code can't be added any more", async () => {
  const { el, client, part } = await open(Devices, { type: "features", types: ["devices.link"] }, { type: "devices", devices: [{ id: "mac", kind: "mac", name: "Mac", online: true, this: true }] })
  const press = (name: string) => act(async () => { [...el.querySelectorAll("button")].find((b) => b.textContent!.trim().startsWith(name))!.click() })
  const asked = vi.spyOn(client as any, "send")
  await press("Add a device")
  await press("A phone, Mac or PC with Remy")
  await act(async () => push({ type: "devices.link", id: (asked.mock.lastCall![0] as { id: string }).id, code: "K7Q2XP", url: "https://brain/link/K7Q2XP", expires_at: Date.now() + 600_000 }))
  expect(part("Code")).toContain("K7Q-2XP")
  const work = { ...source.read(), adds: undefined }
  vi.spyOn(source, "read").mockReturnValue(work)
  await act(async () => source.setOffline(false))
  expect(el.querySelector("[aria-label='Choose again']")).toBeNull()
  expect(part("Code")).toContain("K7Q-2XP")
})

it("shows nothing of it to a brain that can't add computers", async () => {
  const work = { ...source.read(), computers: [], adds: undefined }
  vi.spyOn(source, "read").mockReturnValue(work)
  const { el, part } = await open(Devices, { type: "features", types: ["devices.link"] }, { type: "devices", devices: [{ id: "mac", kind: "mac", name: "Mac", online: true, this: true }] })
  await act(async () => { [...el.querySelectorAll("button")].find((b) => b.textContent!.trim() === "Add a device")!.click() })
  expect([...el.querySelectorAll("h2")].map((h) => h.textContent)).toContain("Add a device")
  expect(part("A PC that only codes")).toBeUndefined()
})

const linda = { name: "Linda Kang", handle: "linda@example.com" }
const open3 = [
  { id: "f1", app: "gmail", kind: "reply", from: linda, title: "Dinner on Sunday?", at: Date.now() },
  { id: "f2", app: "gmail", kind: "promised", from: linda, title: "Send Linda the photos", at: Date.now(), chip: "said today" },
  { id: "f3", app: "gmail", kind: "waiting", from: linda, title: "Which flight are you on?", at: Date.now(), chip: "no reply 3 d" },
]

it("tells apart what someone needs, what he promised them and what they owe him", async () => {
  const { part } = await open(People,
    { type: "apps", apps: [{ slug: "gmail", name: "Gmail", status: "connected" }] },
    { type: "feed", items: open3, contacts: [{ id: "f1", app: "gmail", name: "Linda Kang", handle: "linda@example.com", title: "Dinner on Sunday?", at: Date.now() }] })
  expect(part("Needs you")).toMatch(/Dinner on Sunday\?/)
  expect(part("Needs you")).not.toMatch(/photos|flight/)
  expect(part("You promised")).toContain("Send Linda the photos")
  expect(part("Waiting on Linda")).toContain("Which flight are you on?")
})

it("shows beside his to-dos what he promised and what others owe him", async () => {
  const { part } = await open(({ route }) => <Issues todos route={route} container={null} />, { type: "feed", items: open3 })
  expect(part("You promised")).toContain("Send Linda the photos")
  expect(part("Waiting on others")).toContain("Which flight are you on?")
  expect(document.body.textContent).not.toContain("Dinner on Sunday?")
})

it("says how many more there are beside his to-dos than it shows, and shows them when he asks", async () => {
  const items = Array.from({ length: 7 }, (_, i) => ({ id: "p" + i, app: "gmail", kind: "promised" as const, from: linda, title: "Promise " + (i + 1), at: Date.now() }))
  const { el, part } = await open(({ route }) => <Issues todos route={route} container={null} />, { type: "feed", items })
  expect(part("You promised")).toContain("Promise 5")
  expect(part("You promised")).not.toContain("Promise 6")
  await press(el, "2 more")
  expect(part("You promised")).toContain("Promise 7")
  expect(part("You promised")).not.toContain("more")
  expect(document.activeElement!.textContent).toMatch(/^Promise 6/)
})

const press = (el: ParentNode, text: string) => act(async () => { [...el.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent)!.includes(text))!.click() })
const notion = { type: "apps", apps: [{ slug: "gmail", name: "Gmail", status: "connected" }, { slug: "notion", name: "Notion", status: "needs_auth", stopped_at: Date.now() }] }

it("says on Account which app stopped, and leads to it", async () => {
  const { el, part } = await open(Settings, notion, { type: "settings", settings: { account: { name: "Karanvir Kang", home: "Home", mac: "Mac" }, apps: [{ app: "Calendar", granted: true }, { app: "Microphone", granted: false }] } })
  await vi.waitFor(() => expect(part("This home")).toContain("AppsNotion stopped"))
  expect(part("This home")).toContain("Permissions1 of 2 allowed")
  await press(el.querySelector('section[aria-label="This home"]')!, "Notion stopped")
  expect(el.querySelector("h1")?.textContent).toBe("Apps")
})

const mailboxes = [
  { key: "k1", account: "karan@example.com", status: "connected" },
  { key: "k2", account: "hello@remy.example", status: "connected" },
  { key: "k3", account: "old@remy.example", status: "needs_auth" },
]
const gmails = { type: "apps", apps: [{ slug: "gmail", name: "Gmail", status: "connected", accounts: mailboxes }] }

it("lists each account once in Settings, with whether it's connected and one thing to do", async () => {
  source.read().connections = mailboxes.map((m) => ({ id: "gmail:" + m.key, slug: "gmail", account_key: m.key, app: "Gmail", account: m.account, status: m.status as "connected", allowed: { remy: "act" } }))
  const { el } = await open(({ route }) => <Settings route={route} />, gmails)
  await press(el, "Apps")
  for (const { account } of mailboxes) expect(el.textContent!.split(account), account).toHaveLength(2)
  expect(el.textContent).toContain("karan@example.com · Connected")
  expect(el.textContent).toContain("old@remy.example · Signed out")
  const offers = (account: string) => [...el.querySelectorAll("button")].map((b) => b.getAttribute("aria-label") ?? "").filter((name) => name.includes(account))
  expect(offers("hello@remy.example")).toEqual(["Manage Gmail (hello@remy.example)"])
  expect(offers("old@remy.example")).toEqual(["Reconnect Gmail (old@remy.example)", "Remove Gmail (old@remy.example)"])
})

it("manages one account from its row: which bots may use it, and removing it", async () => {
  source.read().connections = mailboxes.map((m) => ({ id: "gmail:" + m.key, slug: "gmail", account_key: m.key, app: "Gmail", account: m.account, status: m.status as "connected", allowed: { remy: "act" } }))
  const { client, el } = await open(({ route }) => <Settings route={route} />, gmails)
  const removed = vi.spyOn(client, "removeAccount").mockImplementation(() => {})
  await press(el, "Apps")
  await press(el, "Manage Gmail (hello@remy.example)")
  const juno = document.querySelector('[aria-label="Who may use hello@remy.example"] [role=radiogroup][aria-label="Juno"]')!
  await act(async () => [...juno.querySelectorAll("button")].find((b) => b.textContent === "Read")!.click())
  await vi.waitFor(() => expect(source.read().connections.map((c) => c.allowed.juno)).toEqual([undefined, "read", undefined]))
  await press(document, "Remove Gmail (hello@remy.example)")
  expect(removed).not.toHaveBeenCalled()
  await act(async () => [...document.querySelectorAll<HTMLElement>("[role=alertdialog] button")].find((b) => b.textContent === "Remove")!.click())
  expect(removed).toHaveBeenCalledExactlyOnceWith("gmail", "k2")
  expect(document.querySelector('[aria-label="Who may use hello@remy.example"]')).toBeNull()
})

it("says why an account can't be removed, in place of a button that does nothing", async () => {
  const twins = ["k1", "k2"].map((key) => ({ key, account: "karan@example.com", status: "connected" }))
  source.read().connections = twins.map((m) => ({ id: "gmail:" + m.key, slug: "gmail", account_key: m.key, app: "Gmail", account: m.account, status: "connected" as const, allowed: { remy: "act" } }))
  const { el } = await open(({ route }) => <Settings route={route} />, { type: "apps", apps: [{ slug: "gmail", name: "Gmail", status: "connected", accounts: twins }, { slug: "linear", name: "Linear", status: "connected" }] })
  await press(el, "Apps")
  expect(el.textContent).toContain("Connected · Removal unavailable")
  await press(el, "Manage Gmail (karan@example.com · Connection 2)")
  const manage = document.querySelector('[data-slot="popover-content"]')!
  expect(manage.textContent).toContain("Removal unavailable")
  expect([...manage.querySelectorAll("button")].filter((b) => /Remove/.test(b.textContent!))).toEqual([])
  expect(manage.className).toContain("max-h-(--radix-popover-content-available-height)")
})

it("keeps a stopped app to one button, with reconnecting behind it", async () => {
  const { el } = await open(({ route }) => <Bar route={route} search={() => {}} stop={() => {}} dock={false} setDock={() => {}} />, notion)
  await press(el, "Check Notion")
  expect(document.querySelector('[aria-label^="Reconnect Notion"]')).not.toBeNull()
  await press(document, "Hide Notion")
  expect(el.textContent).not.toContain("Check Notion")
})

it("shows meetings named after someone, what Remy remembers and what it did for them", async () => {
  const day = 86_400_000, now = Date.now()
  const { client, el, part } = await open(People,
    { type: "apps", apps: [{ slug: "gmail", name: "Gmail", status: "connected" }] },
    { type: "feed", items: [], contacts: [] })
  await act(async () => client.contacts.set({ status: "ready", mac: [{ id: "m", name: "Mike Alvarez", organization: "", emails: ["mike@example.com"], phones: [] }] }))
  await act(async () => (client as unknown as { set: (state: object) => void }).set({ facts: [{ id: "k1", kind: "about", text: "Mike prefers texts", at: now, source: "saved" }], calendar: { calendars: [], events: [{ id: "e1", calendar: "c", title: "Call Mike back", start: now + day, end: now + day + 1 }, { id: "e2", calendar: "c", title: "Site visit", start: now - day, end: now - day + 1, attendees: [{ name: "Mike", email: "mike@example.com" }] }] } }))
  expect(el.querySelector("h2")?.textContent).toBe("Mike Alvarez")
  expect(part("Coming up")).toContain("Call Mike back")
  expect(part("Met lately")).toContain("Site visit")
  expect(part("With Remy")).toMatch(/Mike/)
  expect(part("Notes")).toContain("Mike prefers texts")
  expect(el.textContent!.split("Mike prefers texts")).toHaveLength(2)
})

it("says this Mac is offline, and doesn't count it as online, while the connection is away", async () => {
  const { el } = await open(Devices, { type: "devices", devices: [{ id: "mac", kind: "mac", name: "Mac", online: true, this: true }, { id: "phone", kind: "iphone", name: "iPhone", online: true }] })
  const rows = () => [...el.querySelectorAll("nav button")].map((b) => b.textContent).slice(0, 2)
  expect(rows()).toEqual(["This MacOnline", "iPhoneOnline"])
  await act(async () => { push({ type: "connection", state: "offline" } as Inbound); source.setOffline(true) })
  expect(rows()).toEqual(["This MacOffline", "iPhoneCan't check"])
  expect(el.querySelector("aside > p")!.textContent).toBe("")
  act(() => root!.unmount())
  const { part } = await open(Settings, { type: "settings", settings: { account: { name: "Karanvir Kang", home: "Home", mac: "Mac" }, apps: [] } }, { type: "devices", devices: [{ id: "mac", kind: "mac", name: "Mac", online: true, this: true }] }, { type: "connection", state: "offline" })
  expect(part("This home")).not.toContain("1 of 1 online")
})

it("counts his devices the same in Settings as in Devices, with the PCs that only code", async () => {
  const devices = { type: "devices", devices: [{ id: "mac", kind: "mac", name: "Mac", online: true, this: true }, { id: "phone", kind: "iphone", name: "iPhone", online: false }] }
  const list = await open(Devices, { type: "features", types: ["devices.link"] }, devices)
  const count = list.el.querySelector("aside p")!.textContent!
  act(() => root!.unmount())
  const { part } = await open(Settings, { type: "settings", settings: { account: { name: "Karanvir Kang", home: "Home", mac: "Mac" }, apps: [] } }, devices)
  await vi.waitFor(() => expect(part("This home")).toContain("Devices" + count))
  expect(count).not.toContain("of 2")
})

it("offers in the list only what can be done from here on a to-do from another app", async () => {
  source.read().issues.push(task({ id: "x", list: "l", title: "Pay the gas bill", priority: "high" }, [{ id: "l", name: "Inbox", source: "todoist" } as never]))
  const { el } = await open(({ route }) => <Issues route={route} container={null} todos />)
  const row = [...el.querySelectorAll("[role=option]")].find((one) => one.textContent!.includes("Pay the gas bill"))!
  const controls = [...row.querySelectorAll("button")]
  expect(controls.map((one) => one.getAttribute("aria-label"))).toEqual(["Move"])
  await act(async () => controls[0].click())
  expect([...document.querySelectorAll("[cmdk-item]")].map((one) => one.textContent)).toEqual(["To do", "Done"])
})
