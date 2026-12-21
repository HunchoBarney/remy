// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { Inbound, Outbound } from "@/bridge/types"
import { RemyProvider } from "@/state"
import { Whoop, type WhoopLatest, type WhoopStatus } from "./whoop"
import { WhoopSetup } from "./whoop-setup"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []
afterEach(() => cleanups.splice(0).forEach((clean) => clean()))

function mount(status: WhoopStatus) {
  let receive: (message: Inbound) => void = () => {}
  const sent: Outbound[] = []
  const client = new RemyClient({ subscribe: (push) => { receive = push; return () => {} }, send: (request) => sent.push(request) })
  client.start()
  receive({ type: "settings", settings: { epoch: "first", hotkey: "", apps: [] } })
  receive({ type: "connection", state: "online" })
  const element = document.createElement("div")
  document.body.append(element)
  const root = createRoot(element)
  const requests: string[] = []
  const answers = new Map<number, (value: WhoopLatest) => void>()
  function show(key: string, state = status) {
    const link = {
      account: "first", status: state,
      connect: () => requests.push("connect"),
      disconnect: () => requests.push("disconnect"),
      latest: () => new Promise<WhoopLatest>((resolve) => answers.set(requests.push("latest"), resolve)),
    }
    act(() => root.render(<RemyProvider client={client}><Whoop key={key} link={link} /></RemyProvider>))
  }
  show("first")
  cleanups.push(() => { act(() => root.unmount()); client.dispose(); element.remove() })
  const click = (text: string) => {
    const button = Array.from(element.querySelectorAll("button")).find((el) => el.textContent === text)!
    act(() => button.click())
    return requests.length
  }
  const push = async (message: Inbound) => { await act(async () => receive(message)) }
  const answer = async (id: number, value: WhoopLatest) => { await act(async () => answers.get(id)!(value)) }
  return { client, sent, show, click, push, element, requests, answer }
}

const sample = { ended: 1775218621689, sleep: 435, light: 240, deep: 65, rem: 130, performance: 88, recovery: 82, hrvMs: 64.3, restingBpm: 47 }
const privateDetails = /82%|7h 15m|64\.3 ms|47 bpm|88%|4h|1h 5m|2h 10m/

function setupGuide(next?: () => void) {
  const root = createRoot(document.createElement("div"))
  act(() => root.render(<WhoopSetup host="mira.example" close={() => {}} next={next} />))
  cleanups.push(() => { act(() => root.unmount()); vi.restoreAllMocks() })
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
  const click = async (name: string) => {
    const button = Array.from(dialog.querySelectorAll("button")).find(item => item.textContent?.trim() === name)!
    await act(async () => button.click())
  }
  return { dialog, click }
}

it("guides OAuth without a credential field or shared callback and copies only setup information", async () => {
  const next = vi.fn()
  const { dialog, click } = setupGuide(next)
  const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined)
  expect(dialog.textContent).toContain("https://mira.example/oauth/whoop/callback")
  expect(dialog.textContent).toContain("Permission for Remy is still unconfirmed")
  expect(dialog.querySelector("input, textarea, form, a[href]")).toBeNull()
  await click("Copy read scopes")
  await click("Copy callback path")
  await click("Copy setup guide")
  const [scopes, path, guide] = copy.mock.calls.map(([value]) => value)
  expect(scopes).toBe("read:sleep read:recovery")
  expect(path).toBe("/oauth/whoop/callback")
  expect(guide).toContain("https://developer-dashboard.whoop.com/apps/create")
  expect(guide).not.toMatch(/workers\.dev|client_secret=|access_token=|read:cycles|read:workout|mira\.example/)
  await click("Your server")
  expect(dialog.textContent).toContain("Keep credentials on the server")
  expect(dialog.querySelector("input, textarea, form, a[href]")).toBeNull()
  expect(next).not.toHaveBeenCalled()
  await click("Simulate sign-in")
  expect(next).toHaveBeenCalledOnce()
})

it("falls back to selectable text and cannot link from the read-only guide", async () => {
  const { dialog, click } = setupGuide()
  vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("Clipboard unavailable"))
  await click("Copy callback path")
  expect(dialog.querySelector("pre")?.textContent).toBe("/oauth/whoop/callback")
  expect(dialog.textContent).not.toContain("Copied")
  await click("Your server")
  expect(dialog.textContent).not.toContain("Simulate sign-in")
  await click("Back")
  expect(dialog.textContent).toContain("Use your own WHOOP app")
})

it("keeps personal setup separate and never opens the old shared handoff, even after a click", async () => {
  const { client, sent, element, push, click, requests, show } = mount("setup")
  expect(element.textContent).toContain("Use your own developer app")
  expect(element.querySelector("input,textarea")).toBeNull()
  const url = "https://remy-brain.gokayakusa.workers.dev/v1/apps/whoop/start?ticket=" + "x".repeat(43)
  const legacy = { type: "apps.whoop", id: "not-a-click", status: "pending", url } as unknown as Inbound
  await push(legacy)
  expect(requests).toEqual([])
  click("Set up")
  expect(requests).toEqual(["connect"])
  await push(legacy)
  expect(sent.some((message) => message.type === "open")).toBe(false)
  expect(JSON.stringify(client.state)).not.toContain("ticket=")
  show("first", "denied")
  expect(element.textContent).toContain("Permission declined")
  expect(element.textContent).not.toContain("View latest")
})

it("keeps a requested readout out of client and snapshot inputs, hides it on blur and never restores it on reopen", async () => {
  const { client, sent, element, push, click, show, answer, requests } = mount("connected")
  expect(requests).toEqual([])
  expect(element.textContent).not.toMatch(privateDetails)
  const id = click("View latest")
  expect(requests).toEqual(["latest"])
  await push({ type: "apps.whoop", id: "unrelated", status: "connected", latest: sample } as unknown as Inbound)
  expect(element.textContent).not.toMatch(privateDetails)
  await answer(id, sample)
  expect(element.textContent).toContain("7h 15m")
  expect(element.textContent).toContain("82%")
  for (const label of ["Light", "4h", "Deep", "1h 5m", "REM", "2h 10m", "88%", "64.3 ms", "47 bpm"]) expect(element.textContent).toContain(label)
  const details = element.querySelector('[aria-label="Latest WHOOP readings"]')!
  expect(details.closest('[role="status"], [role="alert"], [aria-live]')).toBeNull()
  expect(element.querySelector('[aria-expanded="true"]')?.getAttribute("aria-controls")).toBe(details.id)
  expect(client.state.apps).toEqual([])
  const stored = /1775218621689|"sleep":435|"recovery":82|"hrvMs"|"restingBpm"|"performance":88|"light":240|"deep":65|"rem":130/
  expect(JSON.stringify(client.state)).not.toMatch(stored)
  expect(JSON.stringify(localStorage)).not.toMatch(stored)
  act(() => { window.dispatchEvent(new Event("blur")) })
  expect(element.textContent).not.toMatch(privateDetails)
  await answer(click("View latest"), sample)
  expect(element.textContent).toContain("82%")
  show("reopened")
  expect(element.textContent).not.toMatch(privateDetails)
  expect(requests).toEqual(["latest", "latest"])
  expect(JSON.stringify(sent)).not.toMatch(/whoop/i)
})

it("uses only actual stage shares, with an exact local end date and text alternatives for every segment", async () => {
  const { element, answer, click } = mount("connected")
  const ended = +new Date(2026, 11, 10, 7, 10)
  const latest = { ended, sleep: 444, light: 240, deep: 84, rem: 120, performance: 88, recovery: 72, hrvMs: 64, restingBpm: 52 }
  await answer(click("View latest"), latest)
  expect(element.querySelector("time")?.dateTime).toBe(new Date(ended).toISOString())
  for (const value of ["7h 24m", "4h", "1h 24m", "2h", "72%", "64 ms", "52 bpm", "88%"]) expect(element.textContent).toContain(value)
  const bars = element.querySelectorAll<HTMLElement>('[data-slot="sleep-stages"] > *')
  expect(bars.length).toBe(3)
  ;[240, 84, 120].forEach((minutes, index) => expect(parseFloat(bars[index].style.width)).toBeCloseTo(minutes / 444 * 100))
  click("Hide")
  expect(element.querySelector("time")).toBeNull()
  expect(element.textContent).not.toMatch(/64 ms|52 bpm|72%|7h 24m|88%/)
})

it("clears the entire result on visibility changes and never reuses it while sharing", async () => {
  const { element, answer, click } = mount("connected")
  await answer(click("View latest"), sample)
  expect(element.textContent).toContain("64.3 ms")
  act(() => { document.dispatchEvent(new Event("visibilitychange")) })
  expect(element.textContent).not.toMatch(privateDetails)
  await answer(click("View latest"), "private")
  expect(element.textContent).toContain("screen sharing")
  expect(element.textContent).not.toMatch(privateDetails)
  expect(element.querySelector("time")).toBeNull()
})

it("never fills gaps with estimated stages or presents a pending or absent result as a number", async () => {
  const { element, answer, click } = mount("connected")
  await answer(click("View latest"), { ended: sample.ended, sleep: "missing", light: 240, rem: 120, performance: 88, recovery: "unavailable" })
  expect(element.querySelector('[data-slot="sleep-stages"]')).toBeNull()
  expect(element.textContent).toContain("4h")
  expect(element.textContent).toContain("2h")
  expect(element.textContent).toContain("88%")
  expect(element.textContent).toContain("Not available")
  expect(element.textContent).toContain("Couldn’t load")
  click("Hide")
  await answer(click("View latest"), { ended: sample.ended, sleep: "pending", recovery: "unscorable" })
  expect(element.textContent).toContain("Pending")
  expect(element.textContent).toContain("Not scored")
  expect(element.textContent).not.toMatch(/%| bpm| ms|[0-9]h /)
  expect(element.querySelector('[data-slot="sleep-stages"]')).toBeNull()
})

it("drops late values after blur, connection loss and a different view taking focus", async () => {
  const { element, push, click, show, answer } = mount("connected")
  const late = click("View latest")
  act(() => { window.dispatchEvent(new Event("blur")) })
  await answer(late, sample)
  expect(element.textContent).not.toMatch(privateDetails)
  const closed = click("View latest")
  show("new")
  await answer(closed, sample)
  expect(element.textContent).not.toMatch(privateDetails)
  const prior = click("View latest")
  await push({ type: "connection", state: "offline" })
  expect(element.textContent).toBe("")
  await push({ type: "connection", state: "online" })
  await answer(prior, sample)
  expect(element.querySelector("time")).toBeNull()
  expect(element.textContent).not.toMatch(privateDetails)
})

it("clears numbers at disconnect and distinguishes pending revocation from success", async () => {
  const { element, answer, click, requests, show } = mount("connected")
  await answer(click("View latest"), sample)
  click("Disconnect")
  expect(requests.at(-1)).toBe("disconnect")
  expect(element.textContent).not.toMatch(privateDetails)
  show("first", "revoking")
  expect(element.textContent).toContain("Revocation unconfirmed")
  click("Retry disconnect")
  expect(requests.at(-1)).toBe("disconnect")
  show("first", "ready")
  expect(element.textContent).toContain("Connect")
  expect(element.textContent).not.toContain("View latest")
})

it("allows disconnect while reading and ignores a late connected response from that read", async () => {
  const { click, answer, element, show } = mount("connected")
  const read = click("View latest")
  const remove = click("Disconnect")
  expect(remove).not.toBe(read)
  show("first", "ready")
  await answer(read, sample)
  expect(element.textContent).toContain("Connect")
  expect(element.textContent).not.toMatch(privateDetails)
})

it("never gives a replacement account a reply to the previous account's request", async () => {
  const { click, push, answer, element, client } = mount("connected")
  await push({ type: "settings", settings: { epoch: "first", hotkey: "", apps: [] } })
  const id = click("View latest")
  await push({ type: "settings", settings: { epoch: "replacement", hotkey: "", apps: [] } })
  await answer(id, sample)
  expect("whoop" in client.state).toBe(false)
  expect(element.textContent).toBe("")
})
