// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { toast } from "sonner"
import { RemyClient } from "@/bridge/client"
import { Words, WORDS_KEY } from "@/bridge/words"
import { TooltipProvider } from "@/components/ui/tooltip"
import { RemyProvider } from "@/state"
import { Refused } from "@/work/core"
import { coders, NO_CODER } from "@/work/from-core"
import { startFolders } from "@/work/start-folder"
import { MockWork } from "@/work/mock"
import type { Work } from "@/work/model"
import { WorkProvider, WorkStore } from "@/work/store"
import { sayRefused } from "./alerts"
import { CodeHere } from "./code/here"
import { codeClient, type CodeClient, type CodeThread } from "@/bridge/code"
import { Ask, taker } from "./ask"
import { addDevice, Route } from "./route"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let root: Root | undefined
let source: MockWork
beforeEach(() => { source = new MockWork("live") })
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ""; localStorage.clear(); source.dispose() })

async function open(props: Partial<Parameters<typeof Ask>[0]> = {}, change: Partial<Work> = {}, features = ["devices.link"], local: CodeClient = codeClient) {
  let tell = () => {}
  const subscribe = source.subscribe
  source.subscribe = (listener) => { tell = listener; return subscribe(listener) }
  const read = vi.spyOn(source, "read")
  /** What changes on another device. */
  const now = (change: Partial<Work>) => act(async () => { read.mockReturnValue({ ...source.read(), ...change }); tell() })
  await now(change)
  const run = vi.spyOn(source, "run").mockResolvedValue({ id: "made" })
  const client = new RemyClient({ send: vi.fn(), subscribe: () => () => {} })
  client.state = { ...client.state, features }
  const el = document.body.appendChild(document.createElement("div"))
  root = createRoot(el)
  await act(async () => root!.render(<TooltipProvider><RemyProvider client={client}><WorkProvider store={new WorkStore(source)}><CodeHere.Provider value={local}><Ask place="test" {...props} /></CodeHere.Provider></WorkProvider></RemyProvider></TooltipProvider>))
  const button = (name: string) => [...document.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent!.trim()).startsWith(name))
  const press = (name: string) => act(async () => button(name)!.click())
  /** Focus goes back to the button a moment after its list closes, which would close the next one. */
  const choose = async (name: string) => {
    const opener = document.querySelector("button[data-slot=popover-trigger][aria-expanded=true]")
    await act(async () => [...document.querySelectorAll<HTMLElement>("[cmdk-item]")].find((o) => o.textContent!.startsWith(name))!.click())
    await act(() => vi.waitFor(() => expect(document.activeElement).toBe(opener)))
  }
  const type = (text: string) => act(async () => {
    const area = el.querySelector("textarea")!
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, text)
    area.dispatchEvent(new Event("input", { bubbles: true }))
  })
  const enter = () => act(async () => { el.querySelector("textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })) })
  return { el, client, run, now, button, press, choose, type, enter }
}

it("sends an Enter pressed while the app was opening, once, when it is ready", async () => {
  const { agents } = source.read()
  const { el, run, now, type, enter } = await open({}, { loading: true, agents: [] })
  await type("What's on today?")
  await enter()
  await enter()
  expect(run).not.toHaveBeenCalled()
  expect(el.querySelector("textarea")!.value).toBe("What's on today?")
  await now({ loading: false, agents })
  await now({ loading: false, agents })
  expect(run.mock.calls.map(([command]) => command)).toEqual([expect.objectContaining({ type: "thread.start", text: "What's on today?" })])
})

it("keeps an early Enter through cache hydration and sends it once the record catches up", async () => {
  const { agents } = source.read()
  const { run, now, type, enter } = await open({}, { loading: true, agents: [] })
  await type("What's due this week?")
  await enter()
  await now({ loading: false, syncing: true, agents })
  await enter()
  expect(run).not.toHaveBeenCalled()
  await now({ syncing: false })
  await now({ syncing: false })
  expect(run.mock.calls.map(([command]) => command)).toEqual([expect.objectContaining({ type: "thread.start", text: "What's due this week?" })])
})

it("doesn't send words he changed after pressing Enter too early", async () => {
  const { agents } = source.read()
  const { run, now, type, enter } = await open({}, { loading: true, agents: [] })
  await type("What's on today?")
  await enter()
  await type("What's on tomorrow?")
  await now({ loading: false, agents })
  expect(run).not.toHaveBeenCalled()
})

it("shows the computer a coding task will run on, and runs it on the one he picks", async () => {
  const { run, button, press, choose, type } = await open({ project: "site" })
  expect(button("Runs on")!.textContent!.trim()).toBe("MacBook Pro")
  await press("Runs on")
  expect([...document.querySelectorAll("[cmdk-item]")].map((o) => o.textContent)).toEqual(["STUDIO-PC", "Gaming PCOffline", "MacBook Pro"])
  await choose("Gaming PC")
  expect(button("Runs on")!.getAttribute("aria-label")).toBe("Runs on Gaming PC, offline")
  await type("Fix the footer")
  await press("Send")
  expect(run).toHaveBeenLastCalledWith(expect.objectContaining({ type: "thread.start", project: "site", runner: "dev_pc" }))
})

it("keeps the selected computer through a reconnect, even with duplicate nicknames and identical reported names", async () => {
  const targets = (online: boolean, nickname: string) => {
    const common = { kind: "mac" as const, name: "MacBook Pro", engines: ["codex"], parallel: 1, revision: 1, created_at: 1, updated_at: 1 }
    const devices = [{ id: "work-install-002-a", name: common.name, nickname: "Work" }, { id: "home-install-001-b", name: common.name, nickname }]
    const rows = devices.map(({ id }, i) => ({ ...common, id: "dev_" + id.slice(0, 16), online: !i || online }))
    return coders(online ? rows : rows.reverse(), devices)
  }
  const { run, now, button, press, choose, type } = await open({ project: "site" }, { coders: targets(true, "Home") })
  await press("Runs on")
  await choose("Home")
  await now({ coders: targets(false, "Home") })
  expect(button("Runs on")!.getAttribute("aria-label")).toBe("Runs on Home, offline")
  await now({ coders: targets(true, "Work") })
  expect(button("Runs on")!.getAttribute("aria-label")).toBe("Runs on 1 · Work")
  await type("Fix the footer")
  await press("Send")
  expect(run).toHaveBeenLastCalledWith(expect.objectContaining({ type: "thread.start", runner: "dev_home-install-001" }))
})

it("names no computer for a message that isn't coding work", async () => {
  const { run, button, press, type } = await open()
  expect(button("Runs on")).toBeUndefined()
  await type("What's on today?")
  await press("Send")
  expect(run.mock.lastCall![0]).toMatchObject({ type: "thread.start", runner: undefined })
})

it("says when no computer can code and offers to add one, instead of starting", async () => {
  const add = vi.fn()
  const { el, run, button, press, type, enter } = await open({ project: "site", onAddDevice: add }, { coders: [] })
  expect(el.textContent).toContain("None of your computers is set up for coding yet.")
  await type("Fix the footer")
  expect(button("Send")!.disabled).toBe(true)
  await enter()
  expect(run).not.toHaveBeenCalled()
  await press("Add a device")
  expect(add).toHaveBeenCalled()
})

it("doesn't offer Add a device while codes are off", async () => {
  const { el, button } = await open({ project: "site", onAddDevice: () => {} }, { coders: [] }, [])
  expect(el.textContent).toContain("None of your computers is set up for coding yet.")
  expect(button("Add a device")).toBeUndefined()
})

it("offers Add a device when an issue can't start for the same reason", () => {
  const said = vi.spyOn(toast, "error").mockReturnValue(1), route = new Route()
  const client = new RemyClient({ send: vi.fn(), subscribe: () => () => {} })
  sayRefused(() => route, client)(NO_CODER)
  expect(said, "codes are off").toHaveBeenLastCalledWith(NO_CODER, undefined)
  client.state = { ...client.state, features: ["devices.link"] }
  sayRefused(() => route, client)("Patch is paused. Resume it first.")
  expect(said).toHaveBeenLastCalledWith("Patch is paused. Resume it first.", undefined)
  sayRefused(() => route, client)(NO_CODER)
  const { action } = said.mock.lastCall![1] as { action: { label: string; onClick: () => void } }
  expect(action.label).toBe("Add a device")
  action.onClick()
  expect(route.read()).toEqual(addDevice)
})

it("is a new press when he picks another computer after one that got no answer", async () => {
  const { run, press, choose, type } = await open({ project: "site" })
  run.mockRejectedValueOnce(new Error("No answer"))
  await type("Fix the footer")
  await press("Send")
  await press("Runs on")
  await choose("STUDIO-PC")
  await press("Send")
  const [first, second] = run.mock.calls.map(([command]) => command as { key: string; runner: string })
  expect([first.runner, second.runner]).toEqual(["dev_mac", "rnr_studio"])
  expect(second.key).not.toBe(first.key)
})

type Sent = { key: string; text: string; agent: string; repo?: string; project?: string; issue?: string; runner?: string }
/** Sends once and gets no answer, so what he typed comes back. */
async function unanswered(change: Partial<Work> = {}) {
  const h = await open({ project: "site" }, change)
  h.run.mockRejectedValueOnce(new Error("No answer"))
  await h.type("Fix the footer")
  await h.press("Send")
  return { ...h, sent: () => h.run.mock.calls.map(([command]) => command as unknown as Sent) }
}

it("is the same press when he picks the computer that was already chosen", async () => {
  const { press, choose, sent } = await unanswered()
  await press("Runs on")
  await choose("MacBook Pro")
  await press("Send")
  const [first, second] = sent()
  expect(second).toEqual(first)
})

it("sends it again to the same computer, though another would be the default by then", async () => {
  const h = await unanswered()
  await h.now({ projects: source.read().projects.map((p) => (p.id === "site" ? { ...p, folders: [{ runner: "rnr_studio", name: "site" }] } : p)) })
  expect(h.button("Runs on")!.textContent!.trim()).toBe("MacBook Pro")
  await h.press("Send")
  const [first, second] = h.sent()
  expect(second).toEqual(first)
})

it("sends exactly the same again when the project has lost its repository or is gone", async () => {
  const h = await unanswered()
  const projects = source.read().projects
  for (const now of [projects.map((p) => (p.id === "site" ? { ...p, repo: undefined, repos: [], folders: [] } : p)), projects.filter((p) => p.id !== "site")]) {
    await h.now({ projects: now })
    h.run.mockRejectedValueOnce(new Error("No answer"))
    await h.press("Send")
  }
  const [first, second, third] = h.sent()
  expect(first).toMatchObject({ project: "site", runner: "dev_mac", repo: projects.find((p) => p.id === "site")!.repo })
  expect([second, third]).toEqual([first, first])
})

it("chooses the bot and the computer afresh when he moves an unanswered one to another project", async () => {
  const h = await open({ project: "remy" })
  h.run.mockRejectedValueOnce(new Error("No answer"))
  await h.type("Fix the footer")
  await h.press("Send")
  await h.press("remy")
  await h.choose("remy-site")
  await h.press("Send")
  const [first, second] = h.run.mock.calls.map(([command]) => command as unknown as Sent)
  expect(second.key).not.toBe(first.key)
  expect(second).toMatchObject({ project: "site", agent: taker(source.read(), "site")!.id })
  expect(second.agent).not.toBe(first.agent)
})

it("stays the same press when sending it again is held back before it leaves", async () => {
  const h = await unanswered()
  h.run.mockRejectedValueOnce(new Refused("Still being saved.", "unsent"))
  await h.press("Send")
  await h.press("Send")
  const [first, second, third] = h.sent()
  expect([second, third]).toEqual([first, first])
})

it.each(["conflict", "unsent"] as const)("is a new press after one that was turned down (%s), with what is there by then", async (code) => {
  const h = await open({ project: "site" })
  h.run.mockRejectedValueOnce(new Refused("remy-site no longer starts in him/old.", code))
  await h.type("Fix the footer")
  await h.press("Send")
  await h.now({ projects: source.read().projects.map((p) => (p.id === "site" ? { ...p, repo: "him/new", repos: [{ repo: "him/new" }] } : p)) })
  await h.press("Send")
  const [first, second] = h.run.mock.calls.map(([command]) => command as unknown as Sent)
  expect(second).toMatchObject({ text: "Fix the footer", repo: "him/new" })
  expect(second.key).not.toBe(first.key)
})

it("asks him to choose again when the computer it was sent to is gone", async () => {
  const h = await unanswered()
  await h.now({ coders: source.read().coders.filter((c) => c.id !== "dev_mac") })
  expect(h.button("Send")!.disabled).toBe(true)
  await h.press("Choose a computer")
  await h.choose("STUDIO-PC")
  await h.press("Send")
  expect(h.sent().at(-1)).toMatchObject({ runner: "rnr_studio" })
})

it("keeps a picked computer for that project alone", async () => {
  const { button, press, choose } = await open({ project: "site" })
  await press("Runs on")
  await choose("STUDIO-PC")
  expect(button("Runs on")!.textContent!.trim()).toBe("STUDIO-PC")
  await press("remy-site")
  await choose("remy")
  expect(button("Runs on")!.textContent!.trim()).toBe("MacBook Pro")
})

it("drops an issue when he leaves its project", async () => {
  const { el, run, button, press, choose, type } = await open()
  const issue = source.read().issues.find((i) => i.project === "remy" && i.state === "todo")!
  await type("@" + issue.title.split(" ")[0])
  await act(async () => [...el.querySelectorAll("[role=option]")].find((o) => o.textContent!.includes(issue.title))!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true })))
  expect(button("Remove " + issue.title)).toBeDefined()
  await press("remy")
  await choose("No project")
  expect(button("Remove " + issue.title)).toBeUndefined()
  await type("Look at this")
  await press("Send")
  expect(run.mock.lastCall![0]).toMatchObject({ project: undefined, issue: undefined, runner: undefined })
})

it("asks for a repository when the project is only a folder on another computer", async () => {
  const projects = source.read().projects.map((p) => (p.id === "site" ? { ...p, repo: undefined, repos: [], folders: [{ runner: "dev_mac", name: "site" }] } : p))
  const { el, button, press, choose, type } = await open({ project: "site" }, { projects })
  await type("Fix the footer")
  expect(button("Send")!.disabled).toBe(false)
  await press("Runs on")
  await choose("STUDIO-PC")
  expect(el.textContent).toContain("That computer needs a repository for this project. Add one in Create.")
  expect(button("Send")!.disabled).toBe(true)
})

/** A conversation whose agent is at work on another computer, with the line under the box. */
const talk = (more: Partial<Work["threads"][number]> = {}) => {
  const threads: Work["threads"] = [{ id: "t", title: "Fix it", agent: "patch", at: 1, state: "running", run: "r", runner: "PC", runner_id: "pc", ...more }]
  return [{ thread: "t", bar: "PC", running: true, onStop: vi.fn() }, { threads }] as const
}

it("sends now, or once the work is done, as he chooses, and offers that only while something is at work", async () => {
  const { el, run, button, press, type } = await open(...talk())
  expect(button("When done")).toBeUndefined()
  await type("Then write the notes")
  await press("When done")
  expect(run.mock.lastCall![0]).toMatchObject({ type: "thread.say", thread: "t", text: "Then write the notes", held: true })
  expect(el.querySelector("textarea")!.value).toBe("")
  await type("And the tests")
  await act(async () => { el.querySelector("textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", altKey: true, bubbles: true })) })
  expect(run.mock.lastCall![0]).toMatchObject({ text: "And the tests", held: true })
  await type("Use the old name")
  await press("Send")
  expect(run.mock.lastCall![0]).toMatchObject({ text: "Use the old name" })
  expect(run.mock.lastCall![0]).not.toHaveProperty("held")
})

it("keeps Stop in reach while he writes", async () => {
  const [props, work] = talk()
  const { button, press, type } = await open(props, work)
  await type("Wait")
  expect(button("Send")).toBeDefined()
  await press("Stop")
  expect(props.onStop).toHaveBeenCalledOnce()
})

it("never stops the work with the second click of a double one on Send", async () => {
  const [props, work] = talk()
  const { el, run, button, type } = await open(props, work)
  await type("Use the old name")
  const click = (detail: number) => act(async () => { (button("Send") ?? button("Stop"))!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail })) })
  await click(1)
  expect(run.mock.lastCall![0]).toMatchObject({ type: "thread.say", text: "Use the old name" })
  expect(el.querySelector("textarea")!.value).toBe("")
  await click(2)
  expect(props.onStop).not.toHaveBeenCalled()
  await click(1)
  expect(props.onStop).toHaveBeenCalledOnce()
})

it("says that only looking begins with the next work when what is going on may still change things", async () => {
  const names = async (more: object) => {
    const { el } = await open(...talk(more)), name = el.querySelector("[title='How it works']")!.textContent!.trim()
    act(() => root!.unmount())
    document.body.innerHTML = ""
    return name
  }
  expect(await names({ looks: true, looking: false })).toBe("Only looks next")
  expect(await names({ looks: true, looking: true })).toBe("Only looks")
  expect(await names({ looking: true })).toBe("Only looks for now")
  expect(await names({ looking: false })).toBe("Effort")
})

it("sets how hard a task thinks in its conversation, and only where that does something", async () => {
  const { run, button } = await open(...talk())
  await act(async () => { button("Effort")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })) })
  await act(async () => [...document.querySelectorAll<HTMLElement>("[role=menuitemradio]")].find((i) => i.textContent!.startsWith("High"))!.click())
  expect(run.mock.lastCall![0]).toMatchObject({ type: "thread.set", thread: "t", effort: "high" })
  act(() => root!.unmount())
  document.body.innerHTML = ""
  await open(...talk({ runner: undefined, runner_id: undefined }))
  expect(button("Effort")).toBeUndefined()
})

it("keeps a reply private while reviewing or discarding the exact messages waiting here", async () => {
  const other = { turnId: "third", text: "Keep this private." }
  const first = { turnId: "first", text: "Review my change.\n\nLeave the title." }
  const second = { turnId: "second", text: "And this." }
  const task: CodeThread = { id: "mac", core: "t", status: "completed", title: "Reader", steps: [], folderId: "app", branch: "b", queue: [first, second] }
  const send = vi.fn().mockResolvedValue(undefined)
  const listeners = new Set<() => void>()
  let snapshot = { ...codeClient.getSnapshot(), offline: false, threads: [{ ...task, id: "other", core: "else", queue: [other] }, task] }
  const local: CodeClient = { getSnapshot: () => snapshot, send, subscribe: (notify) => { listeners.add(notify); return () => { listeners.delete(notify) } }, consumeOpen: () => {} }
  const threads: Work["threads"] = [{ id: "t", title: "Reader", agent: "patch", at: 1, runner_id: "mac", project: "app", state: "failed" }]
  const { el, run, now, button, press, enter, type } = await open({ thread: "t", bar: "Mac" }, { threads, subscription: { macs: ["mac"] } }, [], local)
  const held = el.querySelector('[aria-label="Waiting messages"]')!
  expect([...held.querySelectorAll("li span")].map((one) => one.textContent)).toEqual([first.text, second.text])
  expect(el.textContent).not.toContain(other.text)
  for (const text of ["What happened?", "Retry.", first.text]) {
    await type(text)
    await enter()
    expect(button("Send")!.disabled).toBe(true)
    expect(run).not.toHaveBeenCalled()
  }
  await press("Retry all 2 messages")
  await act(() => vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1)))
  const retry = run.mock.calls[0]![0]
  expect(retry).toEqual({ type: "thread.retry", thread: "t", review: expect.stringMatching(/^[a-f0-9]{64}$/) })
  expect(send).not.toHaveBeenCalled()
  const replace = async (queue: NonNullable<CodeThread["queue"]>) => {
    snapshot = { ...snapshot, threads: [{ ...task, queue }] }
    await act(async () => { for (const show of listeners) show() })
  }
  await replace([first])
  let answer!: () => void
  run.mockImplementationOnce(() => new Promise(resolve => { answer = () => resolve({}) }))
  await press("Retry this message")
  await act(() => vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2)))
  await replace([{ ...first, turnId: "replacement" }])
  expect(button("Retry this message")!.disabled).toBe(true)
  await now({ threads: [{ ...threads[0]!, state: "queued" }] })
  await act(async () => answer())
  expect(button("Retry this message")!.disabled).toBe(true)
  await now({ threads })
  expect(button("Retry this message")!.disabled).toBe(false)
  expect(run).toHaveBeenCalledTimes(2)
  await press("Retry this message")
  await act(() => vi.waitFor(() => expect(run).toHaveBeenCalledTimes(3)))
  expect(run.mock.calls[2]![0]).not.toEqual(run.mock.calls[1]![0])
  expect(run.mock.calls[1]![0]).not.toEqual(retry)
  await press("Discard")
  expect(send.mock.calls).toEqual([[{ type: "unqueue", threadId: "mac", turnId: "replacement" }]])
  await replace([])
  expect(el.querySelector("textarea")!.value).toBe(first.text)
  expect(run).toHaveBeenCalledTimes(3)
  await enter()
  expect(run.mock.calls.at(-1)![0]).toMatchObject({ type: "thread.say", text: first.text })
})

const review = "Review the retry logic and propose a patch."
const chat = { id: "personal", agent: "remy", title: "History sentinel", at: 1, state: "done" as const }
const reply = { place: "thread:personal", thread: chat.id, onStarted: vi.fn() }
function connected(): Partial<Work> {
  return {
    threads: [chat], requests: [],
    projects: [{ id: "demo", key: "DEMO", name: "Demo", branch: "main", repo: "demo/site", repos: [{ repo: "demo/site" }],
      folders: [{ runner: "mac", name: "site", folder: "f" }] }],
    coders: [{ id: "mac", name: "Studio", kind: "mac", online: true }],
    subscription: { macs: ["mac"], offers: { mac: [{ folder: "f", repo: "demo/site" }] } },
  }
}
const startButton = () => [...document.querySelectorAll<HTMLButtonElement>("[role=dialog] button")].find((b) => b.textContent === "Start")!
async function prepare(h: Awaited<ReturnType<typeof open>>) {
  await h.type(review)
  await h.press("Start in Create")
  expect(document.querySelector("[role=dialog]")!.textContent).toContain(review)
  expect(startButton().disabled).toBe(true)
  await h.press("Choose project")
  await h.choose("Demo")
  expect(startButton().disabled).toBe(true)
  await h.press("Choose Mac")
  await h.choose("Studio")
  expect(startButton().disabled).toBe(false)
  expect(h.run).not.toHaveBeenCalled()
}

it("never turns a picked project into hosted Chat when it disappears before Send", async () => {
  const h = await open({}, connected())
  await h.type(review)
  await h.press("Project")
  await h.choose("Demo")
  await h.now({ projects: [] })
  await h.enter()
  expect(h.button("Send")!.disabled).toBe(true)
  await h.now(connected())
  await h.enter()
  expect(h.run).not.toHaveBeenCalled()
  expect(h.el.querySelector("textarea")!.value).toBe(review)
  await h.press("Choose a computer")
  await h.choose("Studio")
  await h.press("Send")
  expect(h.run.mock.lastCall![0]).toMatchObject({ type: "thread.start", project: "demo", runner: "mac" })
})

it("does not replace a chosen Mac with a new default", async () => {
  const h = await open({}, connected())
  await h.type(review)
  await h.press("Project")
  await h.choose("Demo")
  await h.now({
    coders: [{ id: "other", name: "Studio", kind: "mac", online: true }],
    subscription: { macs: ["other"], offers: { other: [{ folder: "f" }] } },
    projects: [{ ...connected().projects![0], folders: [{ runner: "other", name: "site", folder: "f" }] }],
  })
  await h.enter()
  expect(h.run).not.toHaveBeenCalled()
  expect(h.button("Choose a computer")).toBeDefined()
})

it.each([false, true])("keeps hosted Reply separate, including after Cancel (connected: %s)", async (signedIn) => {
  const h = await open(reply, { ...connected(), ...(!signedIn && { subscription: { macs: [], problem: "Sign in" } }) })
  if (signedIn) {
    await prepare(h)
    await h.press("Cancel")
  } else {
    await h.type(review)
    expect(h.button("Start in Create")).toBeUndefined()
  }
  expect(h.run).not.toHaveBeenCalled()
  expect(h.el.querySelector("textarea")!.value).toBe(review)
  await h.enter()
  expect(h.run).toHaveBeenCalledTimes(1)
  expect(h.run.mock.calls[0][0]).toMatchObject({ type: "thread.say", thread: chat.id, text: review })
})

it("starts just one read-only root on the reviewed Mac with no Chat context", async () => {
  const onStarted = vi.fn()
  const h = await open({ ...reply, onStarted }, connected())
  await prepare(h)
  const button = startButton()
  await act(async () => { button.click(); button.click() })
  expect(h.run.mock.calls).toEqual([[{ type: "thread.start", agent: "remy", project: "demo", repo: "demo/site", runner: "mac",
    looks: true, text: review, key: expect.any(String), at: expect.any(Number) }]])
  expect(onStarted.mock.calls).toEqual([[{ id: "made", project: "demo" }]])
  expect(h.el.querySelector("textarea")!.value).toBe("")
})

it("drops review on loss of eligibility and does not start on reconnect", async () => {
  const h = await open(reply, connected())
  await prepare(h)
  await h.now({ subscription: { macs: [], problem: "Limit" } })
  await h.now(connected())
  expect(startButton()).toBeUndefined()
  expect(h.run).not.toHaveBeenCalled()
  expect(h.el.querySelector("textarea")!.value).toBe(review)
  await h.press("Start in Create")
  expect(startButton().disabled).toBe(true)
})

it("requires a new selection when a reviewed folder changes", async () => {
  const h = await open(reply, connected())
  await prepare(h)
  await h.now({
    subscription: { macs: ["mac"], offers: { mac: [{ folder: "g" }] } },
    projects: [{ ...connected().projects![0], folders: [{ runner: "mac", name: "site", folder: "g" }] }],
  })
  expect(startButton().disabled).toBe(true)
  await act(async () => startButton().click())
  expect(h.run).not.toHaveBeenCalled()
})

it("keeps refused words, but never resends an uncertain start as a reply", async () => {
  const h = await open(reply, connected())
  h.run.mockRejectedValueOnce(new Refused("Limit", "refused")).mockRejectedValueOnce(new Error("No answer"))
  await prepare(h)
  await act(async () => startButton().click())
  expect(h.el.querySelector("textarea")!.value).toBe(review)
  h.run.mockClear()
  await prepare(h)
  await act(async () => startButton().click())
  await h.now({ offline: true })
  await h.now({ offline: false })
  expect(h.el.textContent).toContain("Check Create")
  expect(h.button("Start in Create")).toBeUndefined()
  await h.enter()
  expect(h.run).toHaveBeenCalledTimes(1)
  expect(h.el.querySelector("textarea")!.value).toBe(review)
})

it("does not offer Create for work in progress, held messages or non-personal conversations", async () => {
  const h = await open(reply, connected())
  await h.type(review)
  for (const patch of [
    { state: "running" as const }, { state: "needs_you" as const }, { state: "queued" as const }, { held: [{ run: "r", text: review }] },
    { parent: "p" }, { issue: "i" }, { agent: "helper" }, { project: "demo" }, { about: { kind: "mail" as const, id: "m", label: "Mail" } },
  ]) {
    await h.now({ threads: [{ ...chat, ...patch }] })
    expect(h.button("Start in Create")).toBeUndefined()
  }
  await h.now(connected())
  h.run.mockRejectedValueOnce(new Error("Unconfirmed"))
  await h.enter()
  expect(h.button("Start in Create")).toBeUndefined()
})

it("leaves another draft alone and ignores confirmation after the home changes", async () => {
  let finish!: (answer: { id: string }) => void
  const onStarted = vi.fn()
  const h = await open({ ...reply, onStarted }, connected())
  h.client.words.set("ask:new", { text: "Other draft" })
  h.run.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
  await prepare(h)
  await act(async () => startButton().click())
  expect(h.client.words.get("ask:new")).toEqual({ text: "Other draft" })
  expect(h.button("Start in Create")).toBeUndefined()
  await h.enter()
  expect(h.run).toHaveBeenCalledTimes(1)
  h.client.words = new Words()
  h.client.words.set("ask:thread:personal", { text: "New home" })
  await act(async () => finish({ id: "task" }))
  expect(onStarted).not.toHaveBeenCalled()
  expect(h.client.words.get("ask:thread:personal")).toEqual({ text: "New home" })
})

const newChat = { place: "new" }
const folderId = "original-checkout"
const nextId = "replacement-checkout"
function checkout(folder?: string): Partial<Work> {
  return {
    ...connected(),
    subscription: { macs: ["mac"], offers: { mac: folder ? [{ folder, repo: "demo/site" }] : [] } },
    projects: [{ ...connected().projects![0], folders: [folderId, nextId].map((id) => ({ runner: "mac", name: "site", folder: id, repo: "demo/site" })) }],
  }
}

async function pickDemo(h: Awaited<ReturnType<typeof open>>) {
  await h.type(review)
  await h.press("Project")
  await h.choose("Demo")
}

async function reopenNewChat(h: Awaited<ReturnType<typeof open>>, work: Partial<Work>, local: CodeClient) {
  expect(h.client.words.key).toBe("preview")
  const saved = localStorage.getItem(WORDS_KEY)!
  expect(saved).toContain(review)
  expect(saved).not.toContain(folderId)
  expect(saved).not.toContain(nextId)
  act(() => root!.unmount())
  document.body.innerHTML = ""
  const opened = await open(newChat, work, [], local)
  expect(opened.client.words.key).toBe(h.client.words.key)
  expect(opened.el.querySelector("textarea")!.value).toBe(review)
  return opened
}

async function confirmMac(h: Awaited<ReturnType<typeof open>>) {
  await h.enter()
  expect(h.run).not.toHaveBeenCalled()
  expect(h.button("Send")!.disabled).toBe(true)
  expect(h.el.querySelector("textarea")!.value).toBe(review)
  await h.press("Choose a computer")
  await h.choose("Studio")
  expect(h.run).not.toHaveBeenCalled()
  await h.press("Send")
  expect(h.run).toHaveBeenCalledTimes(1)
  expect(h.run.mock.calls[0][0]).toMatchObject({ type: "thread.start", project: "demo", repo: "demo/site", runner: "mac", agent: "remy", text: review })
}

it.each([false, true])("keeps Open folder available in New chat until the project is open (reloaded: %s)", async (reload) => {
  const send = vi.fn().mockResolvedValue(undefined)
  const local = { ...codeClient, send, connected: () => true }
  let h = await open(newChat, checkout(), [], local)
  await pickDemo(h)
  if (reload) h = await reopenNewChat(h, checkout(), local)
  expect(h.button("Send")!.disabled).toBe(true)
  expect(h.button("Open folder on this Mac")).toBeDefined()
  await h.press("Runs on")
  await h.choose("Studio")
  await h.enter()
  expect(h.run).not.toHaveBeenCalled()
  await h.press("Open folder on this Mac")
  expect(send.mock.calls).toEqual([[{ type: "chooseFolder" }]])
  await h.now(checkout(folderId))
  await confirmMac(h)
})

it.each([false, true])("requires a fresh New chat choice for a different folder on the same Mac (reloaded: %s)", async (reload) => {
  let h = await open(newChat, checkout(folderId))
  await pickDemo(h)
  await h.press("Runs on")
  await h.choose("Studio")
  expect(h.button("Send")!.disabled).toBe(false)
  if (reload) h = await reopenNewChat(h, checkout(nextId), codeClient)
  else await h.now(checkout(nextId))
  await confirmMac(h)
})

it("does not guess the saved checkout after reopening New chat even when it still looks the same", async () => {
  const h = await open(newChat, checkout(folderId))
  await pickDemo(h)
  expect(h.button("Send")!.disabled).toBe(false)
  await confirmMac(await reopenNewChat(h, checkout(folderId), codeClient))
})

it("keeps a bot’s saved project and Mac separate from New chat selection", async () => {
  const h = await open({ place: "bot:builder", agent: "builder", quiet: true }, {
    ...checkout(folderId),
    agents: [{ id: "builder", name: "Builder", kind: "code", role: "Build", face: 1, instructions: "Check the build", project: "demo", runner_id: "mac" }],
  })
  await h.type(review)
  expect(h.button("Runs on Studio")).toBeDefined()
  await h.enter()
  expect(h.run).toHaveBeenCalledTimes(1)
  expect(h.run.mock.calls[0][0]).toMatchObject({ type: "thread.start", agent: "builder", project: "demo", runner: "mac", text: review })
})

async function mention(h: Awaited<ReturnType<typeof open>>, name: string) {
  await h.type(review + " @" + name)
  const option = [...h.el.querySelectorAll("[role=option]")].find((o) => o.textContent!.startsWith(name))
  await act(async () => { option!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true })) })
  expect(h.el.querySelector("textarea")!.value.trim()).toBe(review)
  expect(h.run).not.toHaveBeenCalled()
}

it.each(["Repair", "Demo", "Other"])("keeps the chosen Mac only for the same project after @%s", async (name) => {
  const demo = connected().projects![0]
  const h = await open(newChat, {
    coders: [...connected().coders!, { id: "book", name: "Laptop", kind: "mac", online: true }],
    subscription: { macs: ["mac", "book"], offers: {
      mac: [{ folder: "f", repo: "demo/site" }, { folder: "g", repo: "demo/other" }],
      book: [{ folder: "b", repo: "demo/site" }],
    } },
    projects: [
      { ...demo, folders: [...demo.folders!, { runner: "book", name: "site", folder: "b" }] },
      { id: "other", key: "OTHER", name: "Other", branch: "main", repo: "demo/other", repos: [{ repo: "demo/other" }], folders: [{ runner: "mac", name: "other", folder: "g" }] },
    ],
    issues: [{ id: "repair", project: "demo", title: "Repair", key: "DEMO-1", state: "todo", priority: 0, labels: [], threads: [], at: 1 }],
  })
  await pickDemo(h)
  expect(h.button("Runs on Studio")).toBeDefined()
  await h.press("Runs on")
  await h.choose("Laptop")
  await mention(h, name)
  await h.press("Send")
  expect(h.run).toHaveBeenCalledTimes(1)
  expect(h.run.mock.calls[0][0]).toMatchObject({ type: "thread.start", agent: "remy", text: review,
    project: name === "Other" ? "other" : "demo", runner: name === "Other" ? "mac" : "book", issue: name === "Repair" ? "repair" : undefined })
})

it.each(["changed", "reopened", "missing"])("does not confirm a %s checkout by mentioning the same agent", async (state) => {
  let h = await open(newChat, checkout(folderId))
  await pickDemo(h)
  if (state === "reopened") h = await reopenNewChat(h, checkout(folderId), codeClient)
  else if (state === "missing") await act(async () => h.client.words.set("ask:new", { text: review, project: "demo" }))
  else await h.now(checkout(nextId))
  expect(h.button("Send")!.disabled).toBe(true)
  await mention(h, "Remy")
  await h.enter()
  expect(h.run).not.toHaveBeenCalled()
  expect(h.button("Send")!.disabled).toBe(true)
  await h.press("Choose a computer")
  await h.choose("Studio")
  expect(h.run).not.toHaveBeenCalled()
  await h.press("Send")
  expect(h.run).toHaveBeenCalledTimes(1)
  expect(h.run.mock.calls[0][0]).toMatchObject({ type: "thread.start", agent: "remy", project: "demo", runner: "mac", text: review })
})

it("binds Chat to the reviewed folder before a delayed refusal, not to the next offer", async () => {
  const h = await open(reply, checkout(folderId))
  let refuse!: (error: Error) => void
  h.run.mockImplementationOnce(() => new Promise((_, reject) => { refuse = reject }))
  await prepare(h)
  await act(async () => startButton().click())
  const [command] = h.run.mock.calls[0]
  await h.now(checkout(nextId))
  expect(startFolders.get(command)).toBe(folderId)
  expect(localStorage.getItem(WORDS_KEY)).not.toContain(folderId)
  await act(async () => refuse(new Refused("Choose again", "refused")))
  expect(h.el.querySelector("textarea")!.value).toBe(review)
  expect(h.run).toHaveBeenCalledTimes(1)
})

it.each([false, true])("does not retarget an unanswered New chat press (reloaded: %s)", async (reload) => {
  let h = await open(newChat, checkout(folderId))
  await pickDemo(h)
  h.run.mockRejectedValueOnce(new Error("No answer"))
  await h.press("Send")
  const [command] = h.run.mock.calls[0]
  expect(startFolders.get(command)).toBe(folderId)
  expect(JSON.stringify(command)).not.toContain(folderId)
  h.run.mockClear()
  if (reload) h = await reopenNewChat(h, checkout(nextId), codeClient)
  else await h.now(checkout(nextId))
  expect(h.run).not.toHaveBeenCalled()
  h.run.mockRejectedValueOnce(new Refused("Choose again", "refused"))
  await h.press("Send")
  const [retry] = h.run.mock.calls[0]
  expect(retry).toEqual(command)
  expect(startFolders.get(retry)).toBe(reload ? null : folderId)
  h.run.mockClear()
  await confirmMac(h)
  expect(startFolders.get(h.run.mock.calls[0][0])).toBe(nextId)
})
