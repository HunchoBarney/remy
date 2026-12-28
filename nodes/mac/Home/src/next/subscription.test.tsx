// @vitest-environment happy-dom
import { act } from "react"
import { afterEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import { TooltipProvider } from "@/components/ui/tooltip"
import { RemyProvider } from "@/state"
import { mountCode, type Mounted } from "@/views/code/harness-mount"
import { emptyWork } from "@/work/model"
import { available, botMac, coders, subscription } from "@/work/from-core"
import { MockWork } from "@/work/mock"
import { WorkProvider, WorkStore } from "@/work/store"
import { Bots } from "./bots"
import { Create } from "./code/goal/page"
import { CodeHere } from "./code/here"
import { Route } from "./route"

delete (Element.prototype as Partial<Element>).animate
Element.prototype.scrollIntoView = () => {}
let view: Mounted, source: MockWork
afterEach(() => { view?.unmount(); source?.dispose(); localStorage.clear() })

const mac = { id: "dev_mac", name: "Mac", kind: "mac" as const, engines: ["codex"], parallel: 1, folders: [{ folder: "here", name: "remy" }], online: true, created_at: 1, updated_at: 1, revision: 1 }

function open(area: "code" | "bots", room?: string) {
  source = new MockWork("live")
  const work = { ...source.read(), threads: [], projects: source.read().projects.filter((p) => p.id === "remy").map((p) => ({ ...p, folders: [{ runner: mac.id, ...mac.folders[0] }] })), subscription: subscription([mac], true) }
  let tell = () => {}
  let shown = work
  source.subscribe = (fn) => { tell = fn; return () => {} }
  source.read = () => shown
  const run = vi.spyOn(source, "run").mockResolvedValue({ id: "result" })
  const store = new WorkStore(source)
  const route = new Route(area === "bots" ? room ? { area, id: room } : { area, page: "new" } : { area })
  const client = new RemyClient({ send: vi.fn(), subscribe: () => () => {} })
  view = mountCode((code) => <TooltipProvider><RemyProvider client={client}><WorkProvider store={store}><CodeHere value={code}>
    {area === "code" ? <Create route={route} /> : <Bots route={route} container={null} />}
  </CodeHere></WorkProvider></RemyProvider></TooltipProvider>, { codex: "signedOut" })
  const change = (codex: "managed" | "limited" | "refused") => act(async () => {
    shown = { ...work, subscription: subscription([{ ...mac, codex }], true) }
    tell()
  })
  const twoMacs = (codex: "limited" | "refused" = "limited") => act(async () => {
    const a = { ...mac, codex }, b = { ...mac, id: "studio", codex: "managed" as const }
    shown = { ...work, coders: coders([a, b]), subscription: subscription([a, b], true),
      projects: work.projects.map(p => ({ ...p, folders: [a, b].map(m => ({ runner: m.id, ...m.folders[0] })) })) }
    tell()
  })
  return { change, run, twoMacs, store }
}

function locked() {
  expect(view.el.querySelector('textarea[aria-label^="Ask "]')).toBeNull()
  expect(view.field("Goal")).toBeNull()
  expect(view.field("What should it do?")).toBeNull()
}

it.each(["code", "bots"] as const)("locks %s even on a deep link and opens real ChatGPT sign-in", async (area) => {
  const { run } = open(area)
  locked()
  await view.click("Connect ChatGPT")
  expect(view.asked()).toContainEqual({ type: "connect" })
  await act(async () => view.push({ codex: "ready", codexAccount: "Example" }))
  locked()
  expect(run).not.toHaveBeenCalled()
})

it.each(["code", "bots"] as const)("explains missing setup and retries an attached helper on %s", async (area) => {
  const { run } = open(area)
  view.client.connected = () => false
  await act(async () => view.push({ codex: "unavailable", offline: true }))
  expect(view.text()).toContain("Create → Connect ChatGPT")
  expect(view.find("Engine")).toBeUndefined()
  expect(view.find("Connect ChatGPT")).toBeUndefined()
  view.client.connected = () => true
  await act(async () => view.push({ codex: "unavailable", offline: false }))
  await view.click("Check again")
  expect(view.asked()).toContainEqual({ type: "refresh" })
  await act(async () => view.push({ codex: "ready", threads: [] }))
  await view.click("Disconnect ChatGPT")
  expect(view.asked()).toContainEqual({ type: "disconnect" })
  locked()
  expect(run).not.toHaveBeenCalled()
})

it("can sign out after a turn refused the same connected account, without starting work", async () => {
  const { run, change } = open("code")
  await change("refused")
  await act(async () => view.push({ codex: "signedOut", codexAccount: "Example", threads: [] }))
  locked()
  await view.click("Disconnect ChatGPT")
  expect(view.asked()).toContainEqual({ type: "disconnect" })
  await act(async () => view.push({ codexAccount: undefined }))
  await view.click("Connect ChatGPT")
  expect(view.asked()).toContainEqual({ type: "connect" })
  locked()
  expect(run).not.toHaveBeenCalled()
})

it("offers explicit sign-out without an account label even after interrupted sign-out", async () => {
  const { run, change } = open("code")
  await change("limited")
  await act(async () => view.push({ codex: "signedOut", threads: [], disconnectRequired: true }))
  await view.click("Disconnect ChatGPT")
  expect(view.asked()).toEqual([{ type: "disconnect" }])
  expect(view.find("Connect ChatGPT")).toBeUndefined()
  await act(async () => view.push({ disconnectRequired: false }))
  await view.click("Connect ChatGPT")
  expect(view.asked().at(-1)).toEqual({ type: "connect" })
  expect(run).not.toHaveBeenCalled()
})

it.each(["code", "bots"] as const)("keeps the unsupported local account visible in %s beside a managed Mac", async area => {
  const { run, twoMacs, store } = open(area, "patch")
  await twoMacs("refused")
  const local = (planUnavailable: boolean) => ({ codex: "ready" as const, planUnavailable, threads: [] })
  await act(async () => view.push(local(true)))
  expect(botMac(store.read(), "remy")).toBe("studio")
  expect(botMac(store.read(), "remy", store.read().agents.find(a => a.id === "patch"))).toBeUndefined()
  if (area === "code") expect(view.field("Ask Patch")).not.toBeNull()
  else expect(view.text()).toContain("Reconnect ChatGPT on this bot’s Mac.")
  expect(view.find("Connect ChatGPT")).toBeUndefined()
  expect(view.find("Disconnect ChatGPT")).toBeDefined()
  await act(async () => view.push(local(false)))
  expect(view.find("Disconnect ChatGPT")).toBeUndefined()
  await act(async () => view.push(local(true)))
  expect(view.asked()).toEqual([])
  await view.click("Disconnect ChatGPT")
  await act(async () => view.push({ ...local(false), codex: "signedOut" }))
  await view.click("Connect ChatGPT")
  expect(view.asked()).toEqual([{ type: "disconnect" }, { type: "connect" }])
  expect(botMac(store.read(), "remy")).toBe("studio")
  expect(run).not.toHaveBeenCalled()
})

it.each(["code", "bots"] as const)("offers local recovery in %s without disconnecting another eligible Mac", async area => {
  const { run, twoMacs, store } = open(area, "patch")
  await twoMacs()
  await act(async () => view.push({ codex: "ready", threads: [] }))
  expect(view.find("Disconnect ChatGPT")).toBeUndefined()
  await act(async () => view.push({ codex: "signedOut", disconnectRequired: true }))
  expect(botMac(store.read(), "remy")).toBe("studio")
  expect(botMac(store.read(), "remy", store.read().agents.find(a => a.id === "patch"))).toBeUndefined()
  if (area === "code") expect(view.field("Ask Patch")).not.toBeNull()
  else expect(view.text()).toContain("Reconnect ChatGPT on this bot’s Mac.")
  await view.click("Disconnect ChatGPT")
  await act(async () => view.push({ disconnectRequired: false }))
  await view.click("Connect ChatGPT")
  expect(view.asked()).toEqual([{ type: "disconnect" }, { type: "connect" }])
  expect(botMac(store.read(), "remy")).toBe("studio")
  expect(run).not.toHaveBeenCalled()
})

it("uses one supported Mac, not a team plan; closes again when access is lost", async () => {
  const { run, change } = open("code")
  await change("managed")
  await view.type("Ask Patch", "Check this build")
  await change("limited")
  expect(view.text()).toContain("limit resets")
  locked()
  await change("refused")
  expect(view.text()).toContain("couldn’t be verified")
  locked()
  expect(run).not.toHaveBeenCalled()
  await change("managed")
  expect(view.field("Ask Patch").value).toBe("Check this build")
  await view.click("Send")
  expect(run).toHaveBeenCalledWith(expect.objectContaining({ type: "thread.start", runner: mac.id, text: "Check this build" }))
})

it("creates a coding bot on the managed project, never a server bot", async () => {
  const { run, change } = open("bots")
  await change("managed")
  await view.type("What should it do?", "Plan my day")
  await view.key("What should it do?", { key: "Enter" })
  expect(run).not.toHaveBeenCalled()
  await view.type("What should it do?", "Check the remy build named Rivet")
  await view.click("Create Rivet")
  expect(run).toHaveBeenCalledWith(expect.objectContaining({ type: "agent.create", agent: expect.objectContaining({ project: "remy", kind: "code" }) }))
})

it("requires a current matching folder and never switches a saved bot to a second Mac", () => {
  const a = { ...mac, codex: "limited" as const }, b = { ...mac, id: "studio", codex: "managed" as const }
  const project = { id: "app", key: "APP", name: "App", branch: "main", repo: "me/app", repos: [{ repo: "me/app" }], folders: [a, b].map((m) => ({ runner: m.id, ...m.folders[0] })) }
  const work = { ...emptyWork, projects: [project], coders: coders([a, b]), subscription: subscription([a, b], true) }
  source = new MockWork("empty")
  const bot = { ...source.read().agents[0], id: "bot", project: project.id, runner_id: a.id }
  expect(botMac(work, project.id)).toBe(b.id)
  expect(botMac(work, project.id, bot)).toBeUndefined()
  for (const folders of [[], [{ ...b.folders[0], repo: "other/app" }]]) {
    expect(botMac({ ...work, subscription: subscription([{ ...b, folders }], true) }, project.id)).toBeUndefined()
  }
})

it("does not offer an offline, unverified or non-Mac runner", () => {
  const managed = { ...mac, codex: "managed" as const }
  expect(subscription([managed], false).macs).toEqual([])
  expect(subscription([mac, { ...managed, online: false }, { ...managed, kind: "pc" }, { ...managed, engines: ["other"] }], true).macs).toEqual([])
})

it("preserves paired names and runner order but only offers a verified Mac by id", () => {
  const trusted = { ...mac, codex: "managed" as const }
  const pc = { ...trusted, id: "rnr_pc", kind: "pc" as const, name: "WORK-PC", created_at: 3 }
  const other = { ...mac, id: "dev_other", created_at: 2 }
  const rows = [trusted, pc, other]
  const devices = [
    { id: "pc", kind: "windows" as const, name: "Windows", computer: "work-pc", nickname: "Mac Studio", online: true },
    { id: "mac", name: "Mac", nickname: "Office" },
    { id: "other", name: "Mac", nickname: "Home", online: true },
  ]
  const list = coders(rows, devices)
  expect(list.map((c) => [c.id, c.name])).toEqual([[pc.id, "Mac Studio"], [other.id, "Home"], [mac.id, "Office"]])
  const work = { ...emptyWork, coders: list, subscription: subscription(rows, true) }
  expect(available(work).map((c) => c.id)).toEqual([mac.id])
  expect(available({ ...work, subscription: subscription([other, pc], true) })).toEqual([])
})
