// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { MotionConfig } from "motion/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { Inbound, Outbound, TvSettings } from "@/bridge/types"
import { RunCard } from "@/components/cards"
import { TVSetup } from "@/components/tv-setup"
import { TooltipProvider } from "@/components/ui/tooltip"
import { openDetail, useDetail } from "@/lib/detail"
import { deviceRunner } from "@/lib/computer-names"
import { Devices } from "@/next/device"
import { Route } from "@/next/route"
import { RemyProvider } from "@/state"
import { emptyWork, type Work } from "@/work/model"
import { WorkProvider, WorkStore } from "@/work/store"
import { DevicesView, RunLine } from "./devices"
import { SettingsView } from "./settings"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate

const tv = { name: "Den TV", host: "10.0.0.2" }
const devices = [{ id: "here", name: "Mac", this: true, kind: "mac" as const }]
const unmounts: (() => void)[] = []
afterEach(() => {
  unmounts.splice(0).forEach((dispose) => dispose())
  openDetail(null)
  vi.useRealTimers()
})

function mount(view = <DevicesView />, initialTv?: TvSettings) {
  let receive: (m: Inbound) => void = () => {}
  const sent: Outbound[] = []
  const client = new RemyClient({ send: (m) => sent.push(m), subscribe: (l) => { receive = l; return () => {} } })
  const push = (m: Inbound) => act(() => receive(m))
  const messages = (type: Outbound["type"]) => sent.filter((m) => m.type === type)
  const settings = (tv: TvSettings) => push({ type: "settings", settings: { hotkey: "", apps: [], tv } })
  client.start()
  push({ type: "connection", state: "online" })
  push({ type: "features", types: ["devices.link", "device.control"] })
  if (initialTv) settings(initialTv)
  const el = document.createElement("div")
  document.body.append(el)
  const root = createRoot(el)
  act(() => root.render(<MotionConfig reducedMotion="always"><TooltipProvider><RemyProvider client={client}>{view}</RemyProvider></TooltipProvider></MotionConfig>))
  unmounts.push(() => { act(() => root.unmount()); el.remove(); client.dispose() })
  const click = (label: string, detail = 1) => {
    const button = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === label)
    expect(button, `Missing ${label}: ${el.textContent}`).toBeDefined()
    act(() => { button!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail })) })
  }
  return { el, client, click, messages, push, settings, list: messages("devices.list")[0].id }
}

describe("Devices", () => {
  it("keeps each computer's folders and tasks attached through disconnect, resync and reconnect", () => {
    const name = "開発用MacBookProStudioNorthWest2026NameWithoutSpaces"
    const mac = { id: "a-studio-mac", name: "MacBook Pro", nickname: name, kind: "mac" as const, online: true }
    const here = deviceRunner(mac.id), pc = "rnr_windows"
    const longTitle = "Retest " + "小さなUnbrokenFolderName".repeat(8)
    const localFolder = "Project_" + "StudioFolder".repeat(10)
    const pcFolder = "Windows files"
    const runner = { kind: "mac" as const, online: true, engines: ["codex"], parallel: 2, folders: [{ folder: "f1", name: localFolder }] }
    const computer = { id: pc, kind: "pc" as const, name: "DESKTOP", nickname: name, online: true, engines: ["codex"], parallel: 1, added_at: 1 }
    const other = { ...computer, folders: [{ folder: "f1", name: pcFolder }] }
    const queued = { id: "queued", agent: "lead", runner_id: here, state: "queued" as const, title: longTitle, at: 1 }
    const work: Work = {
      ...emptyWork, adds: "now", computers: [computer], codingDevices: { [here]: runner, [pc]: other },
      projects: [{ id: "p", name: "Studio Project", key: "SP", repos: [], branch: "main", folders: [{ runner: here, folder: "f1", name: localFolder }, { runner: pc, folder: "f1", name: pcFolder }, { runner: here, folder: "removed", name: "Old folder mapping" }] }],
      threads: [queued, ...Array.from({ length: 6 }, (_, i) => ({ ...queued, id: "other-" + i, title: "Other task " + i, at: i + 2 })), { ...queued, id: "pc-task", runner_id: pc, title: "PC task" }],
    }
    let snapshot = work
    let changed = () => {}
    const store = new WorkStore({
      read: () => snapshot, subscribe: (listener) => { changed = listener; return () => {} },
      run: async () => ({}), entries: () => undefined, open: () => () => {}, workspace: async () => { throw Error("No workspace") },
    })
    const update = (patch: Partial<Work>) => act(() => { snapshot = { ...snapshot, ...patch }; changed() })
    const route = new Route({ area: "devices" })
    const { el, push, list, client, messages } = mount(<WorkProvider store={store}><Devices route={route} /></WorkProvider>)
    const group = (title: string) => el.querySelector(`section[aria-label="${title}"]`)
    const devices = () => [...el.querySelectorAll<HTMLButtonElement>('nav[aria-label="Your devices"] button')]
    const heading = () => el.querySelector("header h2")?.textContent
    push({ type: "devices", id: list, devices: [mac] })
    expect(devices()[0].textContent).toContain("1 · " + name)
    expect(devices()[1].textContent).toContain("2 · " + name)
    act(() => { devices()[0].click() })
    expect(group("Coding")?.textContent).toContain("Online")
    expect(group("Folders")?.textContent).toContain(localFolder)
    expect(el.textContent).not.toContain("Old folder mapping")

    push({ type: "connection", state: "connecting" })
    update({ adds: "soon", syncing: true })
    expect(group("Coding")?.textContent).toContain("Can't check")
    expect(el.textContent).not.toMatch(/\d of \d online/)
    expect(devices()[1].textContent).toContain("Can't check")
    expect(group("Last reported folders")?.textContent).toContain(localFolder)

    const directory = (device: typeof mac) => {
      act(() => { client.loadDevices() })
      push({ type: "devices", id: messages("devices.list").at(-1)!.id, devices: [device] })
    }
    push({ type: "connection", state: "online" })
    directory({ ...mac, online: false })
    update({ adds: "now", syncing: false, codingDevices: { [here]: { ...runner, online: false, seen_at: Date.now() }, [pc]: other } })
    expect(devices()[0].textContent).toContain("Offline")
    expect(group("Coding")?.textContent).toContain("Wake this Mac and open Remy.")
    expect(group("Active tasks")?.querySelectorAll("button")).toHaveLength(7)
    expect(group("Active tasks")?.textContent).toContain(longTitle + "Waiting for this computer")
    expect(el.textContent).not.toContain("PC task")

    act(() => { devices()[1].click() })
    expect(heading()).toBe("2 · " + name)
    expect(group("Folders")?.textContent).toContain(pcFolder)
    expect(group("Active tasks")?.textContent).toContain("PC task")
    expect(el.textContent).not.toContain(longTitle)

    act(() => { devices()[0].click() })
    directory({ ...mac, nickname: "Production Mac" })
    update({ codingDevices: { [here]: runner, [pc]: other }, threads: work.threads.map((t) => t.id === queued.id ? { ...t, state: "running", step: "Checking the folder" } : t) })
    expect(heading()).toBe("Production Mac")
    expect(group("Folders")?.textContent).toContain(localFolder)
    expect(group("Active tasks")?.textContent).toContain(longTitle + "Checking the folder")
    update({ syncing: true })
    expect(group("Active tasks")?.textContent).toContain(longTitle + "Progress unconfirmed")
    expect(el.textContent).not.toContain("Checking the folder")

    const capacity = "Waiting for other work on Production Mac to finish."
    const paused = "This bot is paused."
    const failure = "The folder is no longer available."
    update({
      syncing: false,
      codingDevices: { [here]: { ...runner, online: false }, [pc]: other },
      threads: [
        { ...queued, title: "At capacity", step: capacity },
        { ...queued, id: "paused", title: "Paused task", step: paused },
        { ...queued, id: "failed", title: "Failed task", state: "failed", step: failure },
        { ...queued, id: "lost", title: "Lost task", state: "running", lost: true, step: "Production Mac is offline" },
      ],
    })
    expect(group("Active tasks")?.textContent).toContain("At capacity" + capacity)
    expect(group("Active tasks")?.textContent).toContain("Paused task" + paused)
    expect(group("Active tasks")?.textContent).toContain("Lost taskProgress unconfirmed · Production Mac is offline")
    expect(group("Recent tasks")?.textContent).toContain("Failed taskFailed · " + failure)
    expect(group("Active tasks")?.textContent).not.toContain("Waiting for this computer")
    update({ syncing: true })
    expect(group("Active tasks")?.textContent).toContain("At capacityLast reported: " + capacity)
    expect(group("Active tasks")?.textContent).toContain("Paused taskLast reported: " + paused)
    expect(group("Recent tasks")?.textContent).toContain("Failed taskLast reported: Failed · " + failure)
  })

  it.each(["cold", "restored"])("waits for a successful directory retry before naming a %s PC", (start) => {
    const runner = { id: "rnr_study", name: "STUDY-PC", pc: true, status: "Ready", online: true, detail: () => null }
    const { client, push, el, click, messages, list } = mount(<DevicesView computers={{ list: [runner], ready: true, add: () => null }} />)
    if (start === "restored") client.state = { ...client.state, devices: [], stale: { devices: Date.now() - 60_000 } }
    push({ type: "features", types: ["device.nickname"] })
    const add = () => [...el.querySelectorAll("button")].find((b) => b.textContent === "Add nickname")
    expect(add()?.disabled).toBe(true)
    push({ type: "error", id: list, error: "unavailable" })
    expect(add()?.disabled).toBe(true)
    click("Retry")
    expect(add()?.disabled).toBe(true)
    expect(messages("device.nickname")).toHaveLength(0)
    push({ type: "devices", id: messages("devices.list")[1].id, devices: [{ id: "linked", kind: "windows", computer: "study-pc", name: "Windows", nickname: "Work", online: true }] })
    expect(el.querySelector("h2")?.textContent).toBe("Work")
    click("Edit nickname")
    click("Reset nickname")
    expect(messages("device.nickname")[0]).toMatchObject({ target: "device", device: "linked", was: "Work", nickname: null })
  })

  it("refreshes after a nickname acknowledgement without a push and holds editing through a failed refresh", async () => {
    const { el, push, click, messages, list } = mount()
    const pc = { id: "linked", kind: "windows" as const, name: "Study PC", online: true }
    push({ type: "features", types: ["device.nickname"] })
    push({ type: "devices", id: list, devices: [{ ...pc, nickname: "Home" }] })
    click("Edit nickname")
    const input = document.querySelector<HTMLInputElement>('input[aria-label="Nickname"]')!
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Work")
      input.dispatchEvent(new Event("input", { bubbles: true }))
    })
    act(() => { input.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })) })
    expect(messages("device.nickname")[0]).toMatchObject({ was: "Home", nickname: "Work" })
    await act(async () => { push({ type: "ok", id: messages("device.nickname")[0].id }) })
    const edit = () => [...el.querySelectorAll("button")].find((b) => b.textContent === "Edit nickname")
    expect(edit()?.disabled).toBe(true)
    push({ type: "error", id: messages("devices.list")[1].id, error: "unavailable" })
    expect(edit()?.disabled).toBe(true)
    click("Retry")
    expect(edit()?.disabled).toBe(true)
    push({ type: "devices", id: messages("devices.list")[2].id, devices: [{ ...pc, nickname: "Work" }] })
    expect(el.querySelector("h2")?.textContent).toBe("Work")
    click("Edit nickname")
    click("Reset nickname")
    expect(messages("device.nickname")[1]).toMatchObject({ was: "Work", nickname: null })
    await act(async () => {
      push({ type: "devices", devices: [pc] })
      push({ type: "ok", id: messages("device.nickname")[1].id })
    })
    expect(messages("devices.list")).toHaveLength(3)
    expect(el.querySelector("h2")?.textContent).toBe(pc.name)
  })

  it("edits the linked PC even while its coding runner is paired", () => {
    const runner = { id: "rnr_study", name: "STUDY-PC", pc: true, status: "Ready", online: true, detail: () => null }
    const { push, el, click, messages, list } = mount(<DevicesView computers={{ list: [runner], ready: true, add: () => null }} />)
    push({ type: "features", types: ["device.nickname"] })
    push({ type: "devices", id: list, devices: [{ id: "linked", kind: "windows", computer: "study-pc", name: "Windows", nickname: "Work", online: true }] })
    expect(el.querySelectorAll("nav button")).toHaveLength(1)
    expect(el.querySelector("h2")?.textContent).toBe("Work")
    click("Edit nickname")
    click("Reset nickname")
    expect(messages("device.nickname")[0]).toMatchObject({ target: "device", device: "linked", was: "Work", nickname: null })
  })

  it("offers nicknames only when supported, keeps failed edits, and resets to the reported name", async () => {
    const { push, el, click, messages, list } = mount()
    const pc = { id: "desk", kind: "windows" as const, name: "Study PC", online: true }
    push({ type: "devices", id: list, devices: [pc] })
    expect(el.textContent).not.toContain("Add nickname")
    push({ type: "features", types: ["devices.link", "device.nickname"] })
    click("Add nickname")
    const input = document.querySelector<HTMLInputElement>('input[aria-label="Nickname"]')!
    expect(input.maxLength).toBe(48)
    const name = "Atelier-de-développement-international-Montréal"
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, " " + name)
      input.dispatchEvent(new Event("input", { bubbles: true }))
    })
    const save = () => act(() => { input.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })) })
    save()
    const edits = () => messages("device.nickname")
    expect(edits()[0]).toMatchObject({ target: "device", device: pc.id, nickname: name, was: null })
    await act(async () => { push({ type: "error", id: edits()[0].id, error: "Try again" }) })
    expect(input.value.trim()).toBe(name)
    expect(document.body.textContent).toContain("Try again")
    save()
    await act(async () => {
      push({ type: "devices", devices: [{ ...pc, nickname: name }] })
      push({ type: "ok", id: edits()[1].id })
    })
    expect(el.querySelector("h2")?.textContent).toBe(name)
    expect(el.querySelector("nav span.truncate[title]")?.getAttribute("title")).toBe(name)
    click("Edit nickname")
    click("Reset nickname")
    expect(edits()[2]).toMatchObject({ target: "device", device: pc.id, nickname: null, was: name })
    await act(async () => {
      push({ type: "devices", devices: [pc] })
      push({ type: "ok", id: edits()[2].id })
    })
    expect(el.querySelector("h2")?.textContent).toBe(pc.name)
  })

  it.each(["Home", "Devices"])("submits a stuck run retry once from %s, even across a fast receipt", (view) => {
    const run = { id: "nopa", state: "running" as const, title: "Book a table", app: "Safari", device: "Mac", stuck: "Sign-in required" }
    const { click, push, messages, el, client } = mount(view === "Home" ? <RunCard run={run} color="#507EEC" /> : <RunLine run={run} />)
    const label = "Try another way"
    click(label)
    click(label, 2)
    click(label, 0)
    expect(messages("request")).toHaveLength(1)
    const first = messages("request")[0]
    expect(first).toMatchObject({ via: "typed", text: "Try another way: Book a table", receipt: true })
    push({ type: "ok", id: first.id })
    click(label, 2)
    expect(messages("request")).toHaveLength(1)
    click(label, 0)
    expect(messages("request")).toHaveLength(2)
    push({ type: "error", id: messages("request")[1].id, error: "Request refused" })
    expect(el.textContent).toContain("Request refused")
    click(label)
    expect(messages("request")).toHaveLength(3)
    expect(Object.values(client.state.errors)).not.toContain("Request refused")
    expect(messages("stop")).toHaveLength(0)
  })

  it.each(["Set up…", "Change…", "Forget TV…"])("does not activate %s under the second click of a fast enable", (label) => {
    function WithSetup() {
      const detail = useDetail()
      return <><DevicesView />{detail?.kind === "tv" && <TVSetup onDone={vi.fn()} />}</>
    }
    const { click, settings, push, list, messages } = mount(<WithSetup />)
    push({ type: "devices", id: list, devices: [] })
    const paired = label === "Set up…" ? undefined : tv
    settings({ on: false, tv: paired, revision: "A" })
    click("Turn on TV control")
    settings({ on: true, tv: paired, revision: "A" })
    click(label, 2)
    expect(messages("tv.settings")).toHaveLength(1)
    expect(messages("tv.scan")).toHaveLength(0)
    expect(document.querySelector('[role="alertdialog"]')).toBeNull()
    click(label, 0)
    if (label === "Forget TV…") expect(document.querySelector('[role="alertdialog"]')).not.toBeNull()
    else expect(messages("tv.scan")).toHaveLength(1)
  })

  it("enables control only on request and waits for settings, not the Mac's immediate ok", () => {
    const { el, list, push, settings, click, messages } = mount()
    push({ type: "agenda", items: [] })
    push({ type: "devices", id: list, devices: [] })
    settings({ on: false })
    expect(el.textContent).toContain("TV control is off")
    expect(messages("tv.settings")).toHaveLength(0)
    click("Turn on TV control")
    const change = messages("tv.settings")[0]
    expect(change).toMatchObject({ on: true })
    push({ type: "ok", id: change.id })
    expect(el.textContent).not.toContain("Set up…")
    expect(messages("tv.scan")).toHaveLength(0)
    settings({ on: true })
    expect(el.textContent).toContain("Set up…")
  })

  it("hides stale playback and keeps the pairing when turned off; only a confirmed Forget removes it", () => {
    const { el, list, push, settings, click, messages } = mount()
    push({ type: "agenda", items: [] })
    push({ type: "devices", id: list, devices: [] })
    settings({ on: true, tv, revision: "A" })
    push({ type: "device.state", states: [{ device_id: "tv", playing: { app: "Video", title: "Film" }, can: { playback: true } }] })
    click("Turn off TV control")
    expect(messages("tv.settings")).toMatchObject([{ on: false }])
    settings({ on: false, tv, revision: "A" })
    expect(el.textContent).toContain(tv.name)
    expect(el.textContent).not.toMatch(/Playing|Film|Change…/)
    expect(el.querySelector('[aria-label="Pause Film"]')).toBeNull()
    click("Forget TV…")
    click("Cancel")
    expect(messages("tv.forget")).toHaveLength(0)
    click("Forget TV…")
    click("Forget TV")
    expect(messages("tv.forget")).toMatchObject([{ revision: "A" }])
    push({ type: "ok", id: messages("tv.forget")[0].id })
    expect(el.textContent).toContain(tv.name)
    settings({ on: false })
    expect(el.textContent).not.toContain(tv.name)
    expect(messages("tv.settings")).toHaveLength(1)
  })

  it("never scans on opening a disabled setup or after an unconfirmed enable", () => {
    vi.useFakeTimers()
    const { el, click, push, messages, settings } = mount(<TVSetup onDone={vi.fn()} />, { on: false })
    expect(messages("tv.scan")).toHaveLength(0)
    click("Turn on TV control")
    push({ type: "ok", id: messages("tv.settings")[0].id })
    act(() => vi.advanceTimersByTime(16_000))
    expect(el.textContent).toContain("This Mac didn’t confirm the change")
    expect(messages("tv.scan")).toHaveLength(0)
    settings({ on: true })
    expect(messages("tv.scan")).toHaveLength(1)
  })

  it("doesn't rescan or show Retry if the Mac reports control is disabled inside setup", () => {
    const { el, push, settings, messages } = mount(<TVSetup onDone={vi.fn()} />)
    settings({ on: true })
    push({ type: "error", id: messages("tv.scan")[0].id, error: "TV control is off on this Mac." })
    expect(el.textContent).not.toContain("Retry")
    expect(el.textContent).toContain("Turn on TV control")
    expect(messages("tv.settings")).toHaveLength(0)
    expect(messages("tv.scan")).toHaveLength(1)
  })

  it("keeps Add usable after a failed read and retries the list independently of the agenda", () => {
    const { el, click, list, messages, push } = mount()
    push({ type: "error", id: list, error: "Device list failed" })
    expect(el.textContent).toContain("Device list failed")
    expect(el.querySelector('[data-slot="skeleton"]')).toBeNull()
    click("Add a device")
    expect(messages("devices.link")).toHaveLength(1)
    push({ type: "devices.link", id: messages("devices.link")[0].id, error: "rate_limited" })
    expect(el.textContent).toContain("Too many codes")
    click("Done")
    click("Retry")
    expect(messages("devices.list")).toHaveLength(2)
    push({ type: "devices", id: messages("devices.list")[1].id, devices })
    expect(el.textContent).toContain("This Mac")
    expect(el.textContent).not.toContain("Device list failed")
  })

  it("requests a code even when the list is still loading", () => {
    const { click, messages } = mount()
    click("Add a device")
    expect(messages("devices.link")).toHaveLength(1)
  })

  it("offers no code while codes are off, and tries again when one doesn't come", () => {
    const { el, click, push, messages } = mount()
    click("Add a device")
    push({ type: "devices.link", id: messages("devices.link")[0].id, error: "unavailable" })
    expect(el.textContent).toContain("Couldn’t get a code.")
    click("Try again")
    expect(messages("devices.link")).toHaveLength(2)
    push({ type: "devices.link", id: messages("devices.link")[1].id, code: "ABC123", url: "https://example.invalid/mock" })
    expect(el.textContent).toContain("ABC-123")
    push({ type: "features", types: ["device.control"] })
    expect(el.textContent).not.toContain("Add a device")
    expect(el.textContent).not.toContain("ABC-123")
  })

  it("doesn't show the old home's delayed code or its devices after sign-out", () => {
    const { el, list, click, push, messages } = mount()
    click("Add a device")
    const id = messages("devices.link")[0].id
    push({ type: "snapshot.clear" })
    push({ type: "devices.link", id, code: "ABC123", url: "https://example.invalid/mock" })
    push({ type: "devices", id: list, devices })
    expect(el.textContent).not.toContain("ABC-123")
    expect(el.textContent).not.toContain("This Mac")
  })

  it("doesn't let a list retry hide the selected local TV", () => {
    const { el, list, settings, click, push } = mount()
    settings({ on: false, tv })
    push({ type: "error", id: list, error: "unavailable" })
    expect(el.textContent).toContain("Couldn't load your devices.")
    click("Retry")
    expect(el.textContent).toContain("Turn on TV control")
  })

  it("keeps the TV on forget failure and drops a confirmation when the pairing changes", () => {
    const { el, list, settings, click, push, messages } = mount()
    push({ type: "devices", id: list, devices: [] })
    settings({ on: true, tv })
    expect(el.textContent).not.toContain("Forget TV…")
    settings({ on: true, tv, revision: "A" })
    click("Forget TV…")
    settings({ on: true, tv: { name: "Hall TV", host: tv.host }, revision: "B" })
    expect(document.querySelector('[role="alertdialog"]')).toBeNull()
    expect(messages("tv.forget")).toHaveLength(0)
    click("Forget TV…")
    click("Forget TV")
    expect(messages("tv.forget")).toMatchObject([{ revision: "B" }])
    push({ type: "error", id: messages("tv.forget")[0].id, error: "Couldn't forget the TV." })
    expect(el.textContent).toContain("Couldn't forget the TV.")
    expect(el.textContent).toContain("Hall TV")
  })

  it("recovers in Settings from a timed-out read, ignoring the late reply", () => {
    vi.useFakeTimers()
    const { el, list, push, messages, click, settings } = mount(<SettingsView section="devices" />)
    settings({ on: false, tv })
    act(() => vi.advanceTimersByTime(16_000))
    click("Retry")
    push({ type: "devices", id: messages("devices.list")[1].id, devices })
    push({ type: "devices", id: list, devices: [...devices, { id: "old", name: "Old phone" }] })
    expect(el.textContent).toContain("Just this Mac")
    expect(el.textContent).not.toContain("Old phone")
  })
})
