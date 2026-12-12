// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, expect, it } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { Inbound, Outbound, WhoopStatus } from "@/bridge/types"
import { RemyProvider } from "@/state"
import { Whoop } from "./whoop"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []
afterEach(() => cleanups.splice(0).forEach((clean) => clean()))

function mount(status: WhoopStatus) {
  let receive: (message: Inbound) => void = () => {}
  const sent: Outbound[] = []
  const client = new RemyClient({ subscribe: (push) => { receive = push; return () => {} }, send: (request) => sent.push(request) })
  client.start()
  receive({ type: "connection", state: "online" })
  receive({ type: "apps.whoop", status })
  const element = document.createElement("div")
  document.body.append(element)
  const root = createRoot(element)
  function show(key: string) {
    act(() => root.render(<RemyProvider client={client}><Whoop key={key} /></RemyProvider>))
  }
  show("first")
  cleanups.push(() => { act(() => root.unmount()); client.dispose(); element.remove() })
  const click = (text: string) => {
    const button = Array.from(element.querySelectorAll("button")).find((el) => el.textContent === text)!
    act(() => button.click())
    return sent.at(-1)!.id
  }
  const push = async (message: Inbound) => { await act(async () => receive(message)) }
  return { client, sent, show, click, push, element }
}

const sample = { ended: 1775218621689, sleep: 435, light: 240, deep: 65, rem: 130, performance: 88, recovery: 82, hrvMs: 64.3, restingBpm: 47 }
const privateDetails = /82%|7h 15m|64\.3 ms|47 bpm|88%|4h|1h 5m|2h 10m/

it("never opens a link in setup or on an unsolicited response, and opens only Remy's one-time handoff for the matching click", async () => {
  const { client, sent, element, push, click } = mount("setup")
  expect(element.textContent).toContain("Needs setup")
  expect(element.querySelector("button")).toBeNull()
  const url = "https://remy-brain.gokayakusa.workers.dev/v1/apps/whoop/start?ticket=" + "x".repeat(43)
  await push({ type: "apps.whoop", id: "not-a-click", status: "pending", url })
  await push({ type: "apps.whoop", status: "ready" })
  await push({ type: "apps.whoop", id: click("Connect"), status: "pending", url: url.replace(".dev/", ".dev.other.test/") })
  expect(sent.some((message) => message.type === "open")).toBe(false)
  await push({ type: "apps.whoop", id: click("Connect"), status: "pending", url })
  expect(sent.at(-1)).toMatchObject({ type: "open", target: url })
  expect(JSON.stringify(client.state)).not.toContain("ticket=")
  await push({ type: "apps.whoop", status: "denied" })
  expect(element.textContent).toContain("Permission declined")
  expect(element.textContent).not.toContain("View latest")
})

it("keeps a requested readout out of client and snapshot inputs, hides it on blur and never restores it on reopen", async () => {
  const { client, sent, element, push, click, show } = mount("connected")
  expect(sent.filter((r) => r.type === "apps.list").map((r) => r.whoop)).toEqual(["status"])
  expect(element.textContent).not.toMatch(privateDetails)
  const id = click("View latest")
  expect(sent.at(-1)).toMatchObject({ type: "apps.list", whoop: "latest" })
  await push({ type: "apps.whoop", id: "unrelated", status: "connected", latest: sample })
  expect(element.textContent).not.toMatch(privateDetails)
  await push({ type: "apps.whoop", id, status: "connected", latest: sample })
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
  await push({ type: "apps.whoop", id: click("View latest"), status: "connected", latest: sample })
  expect(element.textContent).toContain("82%")
  show("reopened")
  expect(element.textContent).not.toMatch(privateDetails)
  expect(sent.filter((r) => r.type === "apps.list" && r.whoop === "latest")).toHaveLength(2)
})

it("uses only actual stage shares, with an exact local end date and text alternatives for every segment", async () => {
  const { element, push, click } = mount("connected")
  const ended = +new Date(2026, 11, 10, 7, 10)
  const latest = { ended, sleep: 444, light: 240, deep: 84, rem: 120, performance: 88, recovery: 72, hrvMs: 64, restingBpm: 52 }
  await push({ type: "apps.whoop", id: click("View latest"), status: "connected", latest })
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
  const { element, push, click } = mount("connected")
  await push({ type: "apps.whoop", id: click("View latest"), status: "connected", latest: sample })
  expect(element.textContent).toContain("64.3 ms")
  act(() => { document.dispatchEvent(new Event("visibilitychange")) })
  expect(element.textContent).not.toMatch(privateDetails)
  await push({ type: "apps.whoop", id: click("View latest"), status: "connected", latest: "private" })
  expect(element.textContent).toContain("screen sharing")
  expect(element.textContent).not.toMatch(privateDetails)
  expect(element.querySelector("time")).toBeNull()
})

it("never fills gaps with estimated stages or presents a pending or absent result as a number", async () => {
  const { element, push, click } = mount("connected")
  await push({ type: "apps.whoop", id: click("View latest"), status: "connected",
    latest: { ended: sample.ended, sleep: "missing", light: 240, rem: 120, performance: 88, recovery: "unavailable" } })
  expect(element.querySelector('[data-slot="sleep-stages"]')).toBeNull()
  expect(element.textContent).toContain("4h")
  expect(element.textContent).toContain("2h")
  expect(element.textContent).toContain("88%")
  expect(element.textContent).toContain("Not available")
  expect(element.textContent).toContain("Couldn’t load")
  click("Hide")
  await push({ type: "apps.whoop", id: click("View latest"), status: "connected",
    latest: { ended: sample.ended, sleep: "pending", recovery: "unscorable" } })
  expect(element.textContent).toContain("Pending")
  expect(element.textContent).toContain("Not scored")
  expect(element.textContent).not.toMatch(/%| bpm| ms|[0-9]h /)
  expect(element.querySelector('[data-slot="sleep-stages"]')).toBeNull()
})

it("drops late values after blur, connection loss and a different view taking focus", async () => {
  const { element, push, click, show } = mount("connected")
  const late = click("View latest")
  act(() => { window.dispatchEvent(new Event("blur")) })
  await push({ type: "apps.whoop", id: late, status: "connected", latest: sample })
  expect(element.textContent).not.toMatch(privateDetails)
  const closed = click("View latest")
  show("new")
  await push({ type: "apps.whoop", id: closed, status: "connected", latest: sample })
  expect(element.textContent).not.toMatch(privateDetails)
  const prior = click("View latest")
  await push({ type: "connection", state: "offline" })
  await push({ type: "connection", state: "online" })
  await push({ type: "apps.whoop", id: prior, status: "connected", latest: sample })
  expect(element.textContent).toBe("")
})

it("clears numbers at disconnect and distinguishes pending revocation from success", async () => {
  const { element, push, click, sent } = mount("connected")
  await push({ type: "apps.whoop", id: click("View latest"), status: "connected", latest: sample })
  const id = click("Disconnect")
  expect(sent.at(-1)).toMatchObject({ type: "apps.disconnect", slug: "whoop" })
  expect(element.textContent).not.toMatch(privateDetails)
  await push({ type: "apps.whoop", id, status: "revoking" })
  expect(element.textContent).toContain("Revocation unconfirmed")
  await push({ type: "apps.whoop", id: click("Retry disconnect"), status: "ready" })
  expect(element.textContent).toContain("Connect")
  expect(element.textContent).not.toContain("View latest")
})

it("allows disconnect while reading and ignores a late connected response from that read", async () => {
  const { click, push, element, client } = mount("connected")
  const read = click("View latest")
  const remove = click("Disconnect")
  expect(remove).not.toBe(read)
  await push({ type: "apps.whoop", id: remove, status: "ready" })
  await push({ type: "apps.whoop", id: read, status: "connected", latest: sample })
  expect(client.state.whoop).toBe("ready")
  expect(element.textContent).not.toMatch(privateDetails)
})

it("never gives a replacement account a reply to the previous account's request", async () => {
  const { click, push, element, client } = mount("connected")
  await push({ type: "settings", settings: { epoch: "first", hotkey: "", apps: [] } })
  const id = click("View latest")
  await push({ type: "settings", settings: { epoch: "replacement", hotkey: "", apps: [] } })
  await push({ type: "apps.whoop", id, status: "connected", latest: sample })
  expect(client.state.whoop).toBeUndefined()
  expect(element.textContent).toBe("")
})
