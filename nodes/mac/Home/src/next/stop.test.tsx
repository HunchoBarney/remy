// @vitest-environment happy-dom
import { act } from "react"
import { toast } from "sonner"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import { codeClient, type CodeSnapshot, type CodeThread } from "@/bridge/code"
import { TooltipProvider } from "@/components/ui/tooltip"
import { RemyProvider } from "@/state"
import { mountCode, task, type Mounted } from "@/views/code/harness-mount"
import { MockWork } from "@/work/mock"
import type { Bridge, Inbound, Outbound } from "@/bridge/types"
import type { Answer, Command, Thread, Work } from "@/work/model"
import { CORE, CoreSource } from "@/work/core"
import { WorkProvider, WorkStore } from "@/work/store"
import { CodeHere } from "./code/here"
import { Create } from "./code/goal/page"
import { Dock } from "./dock"
import { Route, type Place } from "./route"
import { NextShell } from "./shell"
import { ThreadView } from "./thread"

vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn() }) }))
vi.mock("@/lib/dither", () => ({ useDither: () => false }))
vi.mock("@/components/details", () => ({ DetailHost: () => null }))
vi.mock("@/views/home", () => ({ Home: () => null }))
delete (Element.prototype as Partial<Element>).animate
Element.prototype.scrollIntoView = () => {}

let view: Mounted | undefined, source: MockWork
beforeEach(() => { vi.clearAllMocks(); source = new MockWork("live") })
afterEach(() => { view?.unmount(); view = undefined; source.dispose(); localStorage.clear(); delete (window as { webkit?: unknown }).webkit })

const thread = (id: string, more: Partial<Thread> = {}): Thread => ({ id, title: "Task " + id, agent: "patch", at: 1, state: "running", project: "remy", run: "run-" + id, runner: "MacBook", ...more })
const onMac = (id: string, status: CodeThread["status"] = "running"): CodeThread => ({ ...task, id: "mac-" + id, title: "Task " + id, core: id, status, turnId: "turn-" + id })
const until = (check: () => void) => vi.waitFor(async () => { await act(async () => {}); check() }, 5000)
const said = () => vi.mocked(toast).mock.calls.map(([words]) => words)
const warned = () => vi.mocked(toast.error).mock.calls.map(([words]) => words)

/** What the page has once the link is down. `answer` is what a Stop to Remy's servers comes back with. */
function work(threads: Thread[], { answer = { unreached: true }, offline = true, loading }: { answer?: Answer; offline?: boolean; loading?: boolean } = {}) {
  const plans: Work["plans"] = [{ id: "pln", at: 1, title: "Launch it", goal: "Launch it", project: "remy", state: "started", pieces: threads.map((t) => ({ id: t.id, title: t.title, text: t.title, agent: t.agent, runner: "brain", after: [], state: "going", thread: t.id })) }]
  const shown: Work = { ...source.read(), requests: [], threads, plans, told: [], offline, loading }
  vi.spyOn(source, "read").mockImplementation(() => shown)
  vi.spyOn(source, "run").mockImplementation(async (command: Command) => (command.type === "stop" ? answer : {}))
  return new WorkStore(source)
}
async function open(threads: Thread[], tasks: CodeThread[], { place = { area: "code", page: "goal", id: "pln" }, chat, dock, ...rest }: { place?: Place; chat?: string; dock?: boolean; answer?: Answer; offline?: boolean } = {}) {
  const store = work(threads, rest), route = new Route(place)
  const remy = new RemyClient({ send: vi.fn(), subscribe: () => () => {} })
  await act(async () => {
    view = mountCode((client) => <TooltipProvider><RemyProvider client={remy}><WorkProvider store={store}><CodeHere value={client}>{dock ? <Dock route={route} close={() => {}} /> : chat ? <ThreadView id={chat} route={route} /> : <Create route={route} />}</CodeHere></WorkProvider></RemyProvider></TooltipProvider>, { threads: tasks })
  })
  const mac = view!
  mac.on("stop", ({ threadId }) => { mac.change({ status: "interrupted" }, threadId) })
  const stops = () => mac.asked().flatMap((c) => (c.type === "stop" ? [c.threadId] : []))
  return { ...mac, stops }
}

it("stops a task on this Mac from Create while the link is down", async () => {
  const { click, stops } = await open([thread("a")], [onMac("a")])
  await click("Stop")
  await until(() => expect(said()).toEqual(["Stopped “Task a”."]))
  expect(stops()).toEqual(["mac-a"])
  expect(warned()).toEqual([])
})

it("stops what Remy is doing from Ask Remy's panel", async () => {
  const { click } = await open([thread("a", { agent: "remy", project: undefined })], [], { place: { area: "mail" }, dock: true, answer: {}, offline: false })
  await click("Stop")
  await until(() => expect(source.run).toHaveBeenCalledWith({ type: "stop", thread: "a" }))
  expect(warned()).toEqual([])
})

it("offers nothing to ask while he has words of his own in Ask Remy's box", async () => {
  const { type } = await open([], [], { place: { area: "mail" }, dock: true, offline: false })
  expect(document.body.textContent).toContain("Catch me up")
  await type("Ask Remy", "Only from Priya")
  expect(document.body.textContent).not.toContain("Catch me up")
  await type("Ask Remy", "")
  expect(document.body.textContent).toContain("Catch me up")
})

it("stops a goal's work on this Mac, with what it started, and names what runs elsewhere", async () => {
  const { click, stops } = await open([thread("a"), thread("b", { runner: "Studio PC" }), thread("c", { runner: undefined }), thread("h", { parent: "a", agent: "juno" })], [onMac("a"), onMac("h"), onMac("other")])
  await click("Stop all")
  await click("Stop")
  await until(() => expect(warned()).toEqual(["Stopped “Task a” and “Task h” on this Mac. Couldn’t stop “Task b” on Studio PC and “Task c”, because Remy isn’t connected. Try again once it is."]))
  expect(stops().sort()).toEqual(["mac-a", "mac-h"])
  expect(said()).toEqual([])
})

it("lets him press Stop again when the first one may not have got to this Mac", async () => {
  const { click, stops } = await open([thread("a", { stopping: true, run: undefined })], [onMac("a")])
  await click("Stop")
  await until(() => expect(stops()).toEqual(["mac-a"]))
})

it("stops here what the servers took a Stop for just before the link went", async () => {
  const { click, stops } = await open([thread("a")], [onMac("a")], { chat: "a", answer: { unconfirmed: ["a"] } })
  await click("Stop")
  await until(() => expect(said()).toEqual(["Stopped “Task a”."]))
  expect(stops()).toEqual(["mac-a"])
  expect(warned()).toEqual([])
})

it("says so when this Mac doesn't confirm, and when a task only shows as done here", async () => {
  const { click, on } = await open([thread("a"), thread("b")], [onMac("a"), onMac("b", "completed")])
  on("stop", () => { throw new Error("Action not confirmed. Check Code.") })
  await click("Stop all")
  await click("Stop")
  await until(() => expect(warned()).toEqual(["Couldn’t confirm “Task a” stopped on this Mac. Try again. Couldn’t confirm that “Task b” ended, because Remy isn’t connected. Try again once it is."]))
})

it("doesn't call a task stopped whose next message the servers still hold", async () => {
  const { click, stops } = await open([thread("a", { state: "queued", run: undefined })], [onMac("a", "completed")])
  await click("Stop")
  await until(() => expect(warned()).toEqual(["Couldn’t stop “Task a”, because Remy isn’t connected. Try again once it is."]))
  expect(stops()).toEqual([])
})

it("says the same when he presses Stop again before the link is back", async () => {
  const { click, stops } = await open([thread("a")], [onMac("a")])
  for (const times of [1, 2]) {
    await click("Stop")
    await until(() => expect(said()).toEqual(Array(times).fill("Stopped “Task a”.")))
  }
  expect([stops(), warned()]).toEqual([["mac-a"], []])
})

it("doesn't call a task stopped that a crash cut off, as it may go on", async () => {
  const { click } = await open([thread("a")], [{ ...onMac("a", "interrupted"), error: "Code stopped while this task was running." }])
  await click("Stop")
  await until(() => expect(warned()).toEqual(["Couldn’t confirm that “Task a” ended, because Remy isn’t connected. Try again once it is."]))
})

it("doesn't call a task stopped that is gone from this Mac's list, as after a change of account", async () => {
  const { click, on, push } = await open([thread("a")], [onMac("a")])
  on("stop", () => { push({ threads: [] }); throw new Error("Home changed.") })
  await click("Stop")
  await until(() => expect(warned()).toEqual(["Couldn’t confirm “Task a” stopped on this Mac. Try again."]))
  expect(said()).toEqual([])
})

it("doesn't call a task stopped that turns out to be cut off by a crash when he presses", async () => {
  const { click, on, change } = await open([thread("a")], [onMac("a")])
  on("stop", ({ threadId }) => { change({ status: "interrupted", error: "Code stopped while this task was running." }, threadId) })
  await click("Stop")
  await until(() => expect(warned()).toEqual(["Couldn’t confirm that “Task a” ended, because Remy isn’t connected. Try again once it is."]))
  expect(said()).toEqual([])
})

it("doesn't call a task stopped that finished its turn by itself", async () => {
  const { click, on, change } = await open([thread("a")], [onMac("a")])
  on("stop", ({ threadId }) => { change({ status: "completed" }, threadId) })
  await click("Stop")
  await until(() => expect(warned()).toEqual(["Couldn’t confirm that “Task a” ended, because Remy isn’t connected. Try again once it is."]))
  expect(said()).toEqual([])
})

it("doesn't say the link is down when the servers were only slow", async () => {
  const { click, stops } = await open([thread("a"), thread("b", { runner: "Studio PC" })], [onMac("a")], { offline: false })
  await click("Stop all")
  await click("Stop")
  await until(() => expect(warned()).toEqual(["Stopped “Task a” on this Mac. Remy didn’t answer in time, so “Task b” on Studio PC may still be running. Check before you try again."]))
  expect(stops()).toEqual(["mac-a"])
})

it("leaves a Stop to the servers while they answer", async () => {
  const { click, stops } = await open([thread("a")], [onMac("a")], { answer: { unconfirmed: [] }, offline: false })
  await click("Stop")
  expect(source.run).toHaveBeenCalledWith({ type: "stop", thread: "a" })
  expect([stops(), said(), warned()]).toEqual([[], [], []])
})

async function everything(threads: Thread[], tasks: CodeThread[], { rejection, chat, ends, listed = true, ...rest }: { answer?: Answer; offline?: boolean; loading?: boolean; rejection?: string; chat?: string; /** The chat ends as soon as he presses. */ ends?: boolean; /** This Mac's tasks got to the page before he pressed. */ listed?: boolean } = {}) {
  let now = tasks, revision = codeClient.getSnapshot().revision + 1
  const post = async ({ command }: { command: { type: string } }): Promise<CodeSnapshot & { rejection?: string }> => {
    if (command.type === "stopAll" && !rejection) now = now.map((t) => ({ ...t, status: "interrupted" as const }))
    return { revision: ++revision, codex: "ready", claude: "missing", modes: ["ask"], folders: [], harness: true, threads: now, ...(command.type === "stopAll" && rejection && { rejection }) }
  }
  Object.assign(window, { webkit: { messageHandlers: { remyCode: { postMessage: post } } } })
  const store = work(threads, rest), remy = new RemyClient({ send: vi.fn(), subscribe: () => () => {} })
  Object.assign(remy.state, { connection: "offline" })
  if (chat) Object.assign(remy.state, { runs: [{ id: "chat", title: chat, app: "", device: "Mac", state: "running" }] })
  vi.spyOn(remy, "stopRun").mockImplementation((async () => { if (ends) Object.assign(remy.state, { runs: [] }); return true }) as never)
  await act(async () => { view = mountCode(() => <TooltipProvider><RemyProvider client={remy}><WorkProvider store={store}><NextShell native={false} route={new Route()} /></WorkProvider></RemyProvider></TooltipProvider>) })
  if (!listed) vi.spyOn(codeClient, "getSnapshot").mockReturnValueOnce({ ...codeClient.getSnapshot(), revision: -1, threads: [] })
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: ".", metaKey: true, bubbles: true })) })
  await vi.waitFor(() => expect(said().length + warned().length).toBe(1), 8000)
}

it("just says it stopped everything when all of it ran on this Mac, though the link is down", async () => {
  await everything([thread("a"), thread("b", { state: "queued" })], [onMac("a"), onMac("b", "starting")])
  expect(said()).toEqual(["Stopped everything Remy was doing"])
})

it("doesn't claim it stopped anything when nothing was running and the link is down", async () => {
  await everything([thread("a", { state: "done" })], [onMac("a", "completed")])
  expect(said()).toEqual(["Nothing is running on this Mac"])
  expect(warned()).toEqual([])
})

it("doesn't claim it stopped a task that had already ended here, when the servers never heard", async () => {
  await everything([thread("a")], [onMac("a", "completed")])
  expect(said()).toEqual(["Nothing is running on this Mac"])
  expect(warned()).toEqual([])
})

it("says it stopped everything when a finished task's tests were still running", async () => {
  await everything([], [{ ...onMac("a", "completed"), tests: { runId: "t", state: "running" } }])
  expect(said()).toEqual(["Stopped everything Remy was doing"])
})

it("says it stopped everything when Remy was answering in Chat as he pressed", async () => {
  await everything([], [], { chat: "Book a table", ends: true })
  expect(said()).toEqual(["Stopped everything Remy was doing"])
})

it("doesn't say nothing is running before this Mac's tasks are known", async () => {
  await everything([], [onMac("a")], { listed: false })
  expect(said()).toEqual(["Stopped everything Remy was doing"])
})

it("doesn't claim it stopped anything when nothing was running and the servers didn't answer", async () => {
  await everything([], [], { offline: false })
  expect(said()).toEqual(["Nothing is running on this Mac"])
})

it("names only what may still be running when it stops everything with the link down", async () => {
  await everything([thread("a"), thread("b", { runner: "Studio PC" }), thread("c", { state: "done", runner: undefined })], [onMac("a")])
  expect(warned()).toEqual(["Couldn’t stop “Task b” on Studio PC, because Remy isn’t connected. Try again once it is."])
})

it("doesn't claim everything stopped when it never heard what was running", async () => {
  await everything([], [], { loading: true })
  expect(warned()).toEqual(["Remy is offline, so it can’t confirm its own work stopped. Try again once it’s back."])
  expect(said()).toEqual([])
})

it("says it is still loading when he stops everything before the work is there", async () => {
  await everything([], [], { loading: true, offline: false })
  expect(warned()).toEqual(["Remy is still loading, so it can’t confirm everything stopped. Try again in a moment."])
})

it("doesn't say the link is down when the servers were only slow to stop everything", async () => {
  await everything([thread("a"), thread("b", { runner: "Studio PC" })], [onMac("a")], { offline: false })
  expect(warned()).toEqual(["Remy didn’t answer in time, so “Task b” on Studio PC may still be running. Check before you try again."])
})

it("believes this Mac over a Stop the servers couldn't confirm before the link went", async () => {
  await everything([thread("a")], [onMac("a")], { answer: { unconfirmed: ["a"] } })
  expect(said()).toEqual(["Stopped everything Remy was doing"])
})

it("names the task on this Mac that didn't stop, and the request the servers still have", async () => {
  await everything([thread("a")], [onMac("a", "stopping")], { rejection: "Action not confirmed. Check Code.", chat: "Book a table" })
  expect(warned()).toEqual(["Couldn’t stop “Book a table”, because Remy isn’t connected. Try again once it is. The coding task “Task a” may still be running. Open Code to check."])
}, 10_000)

/** The whole app over what Remy's servers last sent, with the link down: conversations in Create that each run on a computer, and this Mac's own tasks. */
async function cut(ids: string[], tasks: CodeThread[], { at = ids[0], confirms = true, state = "running", online = false } = {}) {
  const row = { revision: 1, created_at: 1, updated_at: 1 }
  const changes = [
    { kind: "agent", object: { ...row, id: "remy", kind: "remy", name: "Remy", avatar: 0, instructions: "", tools: "all", connections: "all" } },
    { kind: "project", object: { ...row, id: "prj", name: "Remy", prefix: "REM", repos: [{ repo: "a/b" }], folders: [] } },
    { kind: "runner", object: { ...row, id: "dev_mac", name: "MacBook", kind: "mac", engines: ["codex"], parallel: 3, online: true } },
    ...ids.flatMap((id) => [
      { kind: "thread", object: { ...row, id, title: "Task " + id, agent: "remy", project: "prj", runner: "dev_mac", state, active: 1, last_at: 1 } },
      { kind: "run", object: { ...row, id: "run-" + id, thread: id, agent: "remy", title: "Task " + id, state, runner: "dev_mac", access: "write", root: "run-" + id, depth: 0, sent: true, started_at: 1 } },
    ]),
  ]
  let heard = 1, missed: unknown[] = []
  const news = (runs: Record<string, object>) => {
    heard++
    return changes.filter((c) => c.kind === "run" && c.object.id.slice(4) in runs).map((c) => Object.assign(c, { object: { ...c.object, revision: heard, ...runs[c.object.id.slice(4)] } }))
  }
  const listeners = new Set<(message: Inbound) => void>()
  const push = (message: unknown) => listeners.forEach((l) => l(message as Inbound))
  const bridge: Bridge = {
    subscribe: (l) => { listeners.add(l); return () => { listeners.delete(l) } },
    send: (raw: Outbound) => {
      const { id, type, query } = raw as unknown as { id: string; type: string; query?: { op: string } }
      if (type.startsWith("core.") && type !== "core.change") queueMicrotask(() => push({ type: "core", id, revision: heard, changes: query?.op === "open" ? changes : query?.op === "sync" ? missed : [], events: [] }))
    },
  }
  let now = tasks, revision = codeClient.getSnapshot().revision + 1
  const snapshot = (): CodeSnapshot => ({ revision: ++revision, codex: "ready", claude: "missing", modes: ["ask"], folders: [], harness: true, threads: now })
  const set = (status: CodeThread["status"], which = (_: CodeThread) => true) => { now = now.map((t) => (which(t) ? { ...t, status } : t)) }
  const post = async ({ command }: { command: { type: string; threadId?: string } }) => {
    if (confirms && command.type === "stopAll") set("interrupted")
    if (confirms && command.type === "stop") set("interrupted", (t) => t.id === command.threadId)
    return { ...snapshot(), ...(!confirms && command.type.startsWith("stop") && { rejection: "Action not confirmed. Check Code." }) }
  }
  Object.assign(window, { webkit: { messageHandlers: { remyCode: { postMessage: post } } } })
  const remy = new RemyClient(bridge), core = new CoreSource(bridge, remy)
  vi.spyOn(remy, "stopRun").mockResolvedValue(true as never)
  remy.start()
  ends.push(core.start())
  const store = new WorkStore(core)
  await act(async () => { push({ type: "connection", state: "online" }); push({ type: "features", types: [CORE] }) })
  await until(() => expect(store.read().threads).toHaveLength(ids.length))
  await act(async () => { view = mountCode(() => <TooltipProvider><RemyProvider client={remy}><WorkProvider store={store}><NextShell native={false} route={new Route({ area: "code", page: "chat", id: at })} /></WorkProvider></RemyProvider></TooltipProvider>) })
  const drop = () => act(async () => { push({ type: "connection", state: "offline" }) })
  if (!online) await drop()
  const { el, find } = view!
  return {
    drop, click: view!.click, text: () => el.textContent!,
    /** The servers say this of the runs of these tasks. */
    tell: (runs: Record<string, object>) => act(async () => { const changes = news(runs); push({ type: "core.changed", revision: heard, changes, events: [] }) }),
    /** The link is back, and with it what the servers say of the runs of these tasks. */
    back: async (runs: Record<string, object>) => {
      missed = news(runs)
      await act(async () => { push({ type: "connection", state: "online" }); push({ type: "features", types: [CORE] }) })
    },
    /** What still says that work is going on. */
    going: () => ({
      rows: ids.filter((id) => el.querySelector(`div[title="Task ${id}"] [aria-label=Working]`)),
      dot: Boolean(el.querySelector("nav[aria-label=Areas] button[aria-label=Create] [aria-label=Working]")),
      thinking: Boolean(el.textContent?.includes("Thinking")), stop: Boolean(find("Stop")), everything: Boolean(el.querySelector("button[title^='Stop everything']")),
    }),
    /** The Mac says by itself what a task is now. */
    mac: (status: CodeThread["status"], id: string) => act(async () => { set(status, (t) => t.core === id); codeClient.receive(snapshot()) }),
  }
}
const ends: (() => void)[] = []
afterEach(() => { ends.splice(0).forEach((end) => end()) })
const all = (rows: string[]) => ({ rows, dot: true, thinking: true, stop: true, everything: true })
const none = { rows: [], dot: false, thinking: false, stop: false, everything: false }

it("shows a task as stopped everywhere once this Mac stopped it, and as before once it works on it again", async () => {
  const { click, going, mac } = await cut(["a"], [onMac("a")])
  expect(going()).toEqual(all(["a"]))
  await click("Stop")
  await until(() => expect(said()).toEqual(["Stopped “Task a”."]))
  expect(going()).toEqual(none)
  await mac("running", "a")
  expect(going()).toEqual(all(["a"]))
})

it("shows a task it stopped as neither lost nor going when the link returns, and as going once the servers say so", async () => {
  const { click, going, back, tell, text } = await cut(["a", "b"], [onMac("a")])
  await click("Stop")
  await until(() => expect(said()).toEqual(["Stopped “Task a”."]))
  expect(going()).toMatchObject({ rows: ["b"], dot: true, thinking: false, stop: false })
  await back({ a: { lost: true }, b: { lost: true } })
  await until(() => expect(going().dot).toBe(false))
  expect(going()).toMatchObject({ rows: ["b"], thinking: false, stop: false })
  expect(text()).not.toContain("MacBook is offline")
  await tell({ a: { lost: undefined } })
  await until(() => expect(going()).toMatchObject({ rows: ["a", "b"], dot: true, thinking: true, stop: true }))
  await tell({ a: { lost: true } })
  await until(() => expect(text()).toContain("MacBook is offline"))
})

it("leaves a task as it was that this Mac couldn't confirm, and one that runs elsewhere", async () => {
  const { click, going } = await cut(["a", "b"], [onMac("a")], { confirms: false })
  await click("Stop")
  await until(() => expect(warned()).toEqual(["Couldn’t confirm “Task a” stopped on this Mac. Try again."]))
  expect(going()).toEqual(all(["a", "b"]))
})

it("shows only this Mac's work as stopped when he stops everything", async () => {
  const { going } = await cut(["a", "b"], [onMac("a")])
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: ".", metaKey: true, bubbles: true })) })
  await until(() => expect(warned()).toEqual(["Couldn’t stop “Task b” on MacBook, because Remy isn’t connected. Try again once it is."]))
  expect(going()).toEqual({ ...none, rows: ["b"], dot: true, everything: true })
})

it("doesn't show work as stopped that the servers sent and this Mac never began", async () => {
  const { going } = await cut(["a"], [onMac("a", "interrupted")], { state: "queued" })
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: ".", metaKey: true, bubbles: true })) })
  await until(() => expect(said().length + warned().length).toBe(1))
  expect(going()).toMatchObject({ rows: ["a"], everything: true })
})

it("shows a task as stopped that he stopped elsewhere on this Mac, but not one a crash cut off", async () => {
  const { going, mac } = await cut(["a", "b"], [onMac("a"), { ...onMac("b"), error: "Code stopped while this task was running." }])
  await mac("interrupted", "a")
  await mac("interrupted", "b")
  expect(going()).toEqual({ ...none, rows: ["b"], dot: true, everything: true })
})

it("shows a task as stopped that ended here before the link went, once he had pressed Stop", async () => {
  const { click, going, mac, drop } = await cut(["a"], [onMac("a")], { online: true })
  await click("Stop")
  await mac("interrupted", "a")
  expect(going().rows).toEqual(["a"])
  await drop()
  await until(() => expect(said()).toEqual(["Stopped “Task a”."]))
  expect(going()).toEqual(none)
})

it("shows everything as stopped that ended here before the link went, once he had pressed Stop everything", async () => {
  const { going, drop } = await cut(["a"], [onMac("a")], { online: true })
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: ".", metaKey: true, bubbles: true })) })
  await drop()
  await until(() => expect(said()).toEqual(["Stopped everything Remy was doing"]))
  expect(going()).toEqual(none)
})

it("doesn't show an idle task as stopped when this Mac refused to stop everything", async () => {
  const { going } = await cut(["a"], [onMac("a", "completed")], { confirms: false })
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: ".", metaKey: true, bubbles: true })) })
  await until(() => expect(said().length + warned().length).toBe(1))
  expect(going().rows).toEqual(["a"])
})

it("doesn't call a task stopped that it never saw a Stop end, as a crash may have cut it off", async () => {
  const { click, going } = await cut(["n"], [onMac("n", "interrupted")])
  await click("Stop")
  await until(() => expect(warned()).toEqual(["Couldn’t confirm that “Task n” ended, because Remy isn’t connected. Try again once it is."]))
  expect([said(), going().rows]).toEqual([[], ["n"]])
})
