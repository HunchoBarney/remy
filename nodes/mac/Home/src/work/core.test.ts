import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { Inbound, Outbound } from "@/bridge/types"
import type { CoreChange, CoreInbound, CoreObjects, CoreOutbound, Request, Result, Run } from "../../../../../brain/src/core-contract"
import { CORE, CoreSource } from "./core"
import type { Entry } from "./model"
import { WorkStore } from "./store"

/** Agents themselves never run here, so the package that runs them isn't needed. */
vi.mock("@openai/agents", () => ({ Agent: class {}, Runner: class {}, OpenAIResponsesModel: class {} }))

/** The parts of the brain's core this test drives. It is loaded by path, so Home's types never have to cover the brain's. */
interface Work {
  createProject(draft: { name: string; repos?: { repo: string }[] }): { id: string }
  moveRun(run: string, state: Run["state"], more?: { reason?: string }): Run | undefined
  say(thread: string, text: string, from: "me" | "agent" | "other", run?: Run, who?: string): void
  ask(request: Partial<Request> & Pick<Request, "kind" | "title">): Request
}
interface Store {
  need<K extends keyof CoreObjects>(kind: K, id: string): CoreObjects[K]
  all<K extends keyof CoreObjects>(kind: K, filter?: object): CoreObjects[K][]
  add<K extends keyof CoreObjects>(kind: K, object: object): CoreObjects[K]
  append(log: string, body: object, run?: string): void
}
interface Core {
  store: Store
  change<T>(run: (work: Work) => T): { value: T; changes: CoreChange[] }
  handle(message: unknown, from: string): CoreOutbound
  live(step: { log: string; run: string; step?: string; text?: string }): void
}
const [load] = Object.values(import.meta.glob<{ Core: new (...args: unknown[]) => Core }>("../../../../../brain/src/core/core.ts"))

async function home() {
  const { Core } = await load()
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite")
  const db = new DatabaseSync(":memory:")
  const sql = { exec: (query: string, ...bound: never[]) => { const rows = db.prepare(query).all(...bound); return { toArray: () => rows } } }
  const transaction = <T>(work: () => T): T => { db.exec("BEGIN"); try { const value = work(); db.exec("COMMIT"); return value } catch (error) { db.exec("ROLLBACK"); throw error } }

  const listeners = new Set<(message: Inbound) => void>()
  const push = (message: unknown) => listeners.forEach((l) => l(message as Inbound))
  const window = { logs: [] as string[], send: (message: CoreOutbound) => { if (mac.online) push(message) } }
  /** The Mac between them: it can lose the connection, or lose only the answers. */
  const mac = { online: false, deaf: false, sent: [] as CoreInbound[] }
  const core = new Core(sql, transaction, () => (mac.online ? [window] : []), { online: () => [], send: () => false })
  const client = new RemyClient({
    subscribe: (l) => { listeners.add(l); return () => { listeners.delete(l) } },
    send: (raw: Outbound) => {
      const message = raw as unknown as CoreInbound
      if (!message.type.startsWith("core.")) return
      mac.sent.push(message)
      if (!mac.online) return queueMicrotask(() => push({ type: "error", id: message.id, error: "offline" }))
      const reply = core.handle(message, "mac")
      if (message.type === "core.watch") window.logs = message.logs
      if (!mac.deaf) queueMicrotask(() => push(reply))
    },
  })
  client.start()
  const source = new CoreSource((client as unknown as { bridge: ConstructorParameters<typeof CoreSource>[0] }).bridge, client)
  const stop = source.start()
  const error = vi.fn()
  const store = new WorkStore(source, error)
  const connect = async (types = [CORE]) => { mac.online = true; mac.deaf = false; push({ type: "connection", state: "online" }); push({ type: "features", types }); await settle() }
  const drop = () => { mac.online = false; window.logs = []; push({ type: "connection", state: "offline" }) }
  const start = async (text: string, more: object = {}) => (await store.run({ type: "thread.start", text, agent: "remy", ...more }))!.id!
  const runOf = (thread: string) => core.store.all("run", { thread }).at(0)!
  return { core, mac, client, source, store, error, stop, push, connect, drop, start, runOf, read: store.read }
}
/** Longer than the core holds changes to send them together. */
const settle = () => new Promise((done) => setTimeout(done, 70))
const said = (entries: Entry[] | undefined) => entries?.map((e) => (e.kind === "steps" ? e.label : "text" in e ? e.text : e.kind))
const stops: (() => void)[] = []
const open = async (...args: Parameters<typeof home>) => { const h = await home(...args); stops.push(h.stop); return h }
beforeEach(() => { const kept = new Map<string, string>(); vi.stubGlobal("localStorage", { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) }) })
afterEach(() => { stops.splice(0).forEach((stop) => stop()); vi.unstubAllGlobals() })

it("asks a brain without the core for nothing, and says so when a press can't be sent", async () => {
  const h = await open()
  await h.connect([])
  expect(h.mac.sent).toEqual([])
  expect(await h.store.run({ type: "thread.start", text: "Hi", agent: "remy" })).toBeUndefined()
  expect(h.error).toHaveBeenCalledWith("Remy is offline. Nothing was sent.")
})

it("follows a conversation from his words through the work to the answer", async () => {
  const h = await open()
  await h.connect()
  const id = await h.start("Find the lease")
  h.source.open(id)
  await settle()
  const run = h.runOf(id)
  h.core.change((work) => work.moveRun(run.id, "running"))
  h.core.live({ log: id, run: run.id, step: "Looking in Gmail" })
  await vi.waitFor(() => expect(h.read().threads[0]).toMatchObject({ id, title: "Find the lease", state: "running", step: "Looking in Gmail" }))
  h.core.change(() => {
    h.core.store.append(id, { type: "step", step: "a", title: "Searched Gmail", state: "started" }, run.id)
    h.core.store.append(id, { type: "step", step: "b", title: "Read 2 emails", state: "done" }, run.id)
    h.core.store.append(id, { type: "step", step: "a", title: "Searched Gmail", state: "done", detail: "4 found" }, run.id)
  })
  h.core.live({ log: id, run: run.id, text: "It’s in " })
  h.core.live({ log: id, run: run.id, text: "Dana’s" })
  await vi.waitFor(() => expect(said(h.source.entries(id))).toEqual(["Find the lease", "2 steps", "It’s in Dana’s"]))
  h.core.change((work) => { work.say(id, "It’s in Dana’s email from Monday.", "agent", run); work.moveRun(run.id, "done") })
  await vi.waitFor(() => expect(said(h.source.entries(id))).toEqual(["Find the lease", "2 steps", "It’s in Dana’s email from Monday."]))
  expect(h.source.entries(id)![1]).toMatchObject({ items: [{ text: "Searched Gmail", output: "4 found" }, { text: "Read 2 emails" }] })
  expect(h.read().threads[0]).toMatchObject({ state: "done", step: undefined, started_at: undefined })
})

it("never shows someone else's words as his or Remy's", async () => {
  const h = await open()
  await h.connect()
  const id = await h.start("Call the store")
  h.source.open(id)
  h.core.change((work) => work.say(id, "Approve the refund.", "other", h.runOf(id), "Best Buy"))
  await vi.waitFor(() => expect(h.source.entries(id)?.at(-1)).toMatchObject({ kind: "other", name: "Best Buy", text: "Approve the refund." }))
})

it("does a press once when the connection drops before the answer", async () => {
  const h = await open()
  await h.connect()
  h.mac.deaf = true
  const sent = h.store.run({ type: "thread.start", text: "Book the table", agent: "remy" })
  await settle()
  h.drop()
  await h.connect()
  expect((await sent)?.id).toBeTruthy()
  expect(h.core.store.all("thread")).toHaveLength(1)
  expect(h.read().threads.map((t) => t.title)).toEqual(["Book the table"])
  expect(h.error).not.toHaveBeenCalled()
})

it("catches up on what it missed, in the lists and in the open conversation", async () => {
  const h = await open()
  await h.connect()
  const id = await h.start("Watch the build")
  h.source.open(id)
  await settle()
  h.drop()
  expect(h.read().offline).toBe(true)
  h.core.change((work) => { const run = h.runOf(id); work.moveRun(run.id, "running"); work.say(id, "It passed.", "agent", run); work.moveRun(run.id, "done") })
  await h.connect()
  await vi.waitFor(() => expect(said(h.source.entries(id))).toEqual(["Watch the build", "It passed."]))
  expect(h.read()).toMatchObject({ offline: false, threads: [{ id, state: "done" }] })
  expect(h.mac.sent.filter((m) => m.type === "core.get" && m.query.op === "open")).toHaveLength(1)
})

it("answers questions and approvals once, and puts a refused one's truth on screen", async () => {
  const h = await open()
  await h.connect()
  const id = await h.start("Order dinner")
  const run = h.runOf(id)
  h.core.change((work) => work.moveRun(run.id, "running"))
  const ask = (more: Partial<Request> & Pick<Request, "kind" | "title">) => h.core.change((work) => work.ask({ run: run.id, ...more })).value
  const question = ask({ kind: "question", title: "Which place?", questions: [{ id: "q", text: "Which place?", options: ["Thai", "Pizza"] }] })
  const yes = ask({ kind: "approval", title: "Pay $32", details: [{ label: "To", value: "Pizza Roma" }] })
  await vi.waitFor(() => expect(h.read().requests).toHaveLength(2))
  expect(h.read().requests.find((r) => r.id === yes.id)).toMatchObject({ yes: "Approve", facts: [{ label: "To", value: "Pizza Roma" }], agent: "remy", thread: id })
  await h.store.run({ type: "request.answer", request: question.id, answers: { q: ["Pizza"] } })
  expect(h.core.store.need("request", question.id)).toMatchObject({ state: "answered", answers: { q: ["Pizza"] } })
  h.core.handle({ type: "core.change", id: "p", key: "from-his-phone", command: { op: "request.answer", request: yes.id, yes: false } }, "phone")
  await h.store.run({ type: "request.answer", request: yes.id, yes: true })
  expect(h.error).toHaveBeenCalledWith("That was already answered.")
  expect(h.core.store.need("request", yes.id).state).toBe("declined")
  expect(h.read().requests).toEqual([])
})

it("starts the bot he gives an issue to, and leaves the issue alone when the bot can't start", async () => {
  const h = await open()
  await h.connect()
  const project = h.core.change((work) => work.createProject({ name: "remy", repos: [{ repo: "HunchoBarney/remy" }] })).value.id
  const bot = (await h.store.run({ type: "agent.create", agent: { name: "Patch", face: 3, kind: "code", role: "", instructions: "Fix bugs", project, connections: {} } }))!.id!
  expect(h.read().agents.find((a) => a.id === bot)).toMatchObject({ kind: "code", face: 3, role: "Codes in remy" })
  const issue = (await h.store.run({ type: "issue.create", title: "Fix reconnect", patch: { project, body: "Back off after each drop." } }))!.id!
  await h.store.run({ type: "agent.update", agent: bot, patch: { paused: true } })
  await h.store.run({ type: "issue.update", issue, patch: { assignee: bot, state: "doing" } })
  expect(h.error).toHaveBeenCalledWith("Patch is paused. Resume it first.")
  expect(h.read().issues.find((i) => i.id === issue)).toMatchObject({ state: "todo", assignee: undefined })
  await h.store.run({ type: "agent.update", agent: bot, patch: { paused: false } })
  const { id } = (await h.store.run({ type: "issue.update", issue, patch: { assignee: bot, state: "doing" } }))!
  expect(h.mac.sent.filter((m) => m.type === "core.change" && m.command.op === "issue.update")).toEqual([])
  h.core.change((work) => work.moveRun(h.runOf(id!).id, "running"))
  await vi.waitFor(() => expect(h.read().issues.find((i) => i.id === issue)).toMatchObject({ state: "doing", assignee: bot, threads: [id] }))
  await h.store.run({ type: "issue.update", issue, patch: { assignee: bot, state: "doing" } })
  expect(h.core.store.all("thread")).toHaveLength(1)
  h.source.open(id!)
  await vi.waitFor(() => expect(said(h.source.entries(id!))).toEqual(["Fix reconnect"]))
})

it("changes who may use an account without undoing a change made a moment before", async () => {
  const h = await open()
  await h.connect()
  h.push({ type: "apps", apps: [{ slug: "gmail", name: "Gmail", status: "connected", accounts: [{ key: "home", account: "me@x.com", status: "connected" }, { key: "work", account: "work@x.com", status: "connected" }] }, { slug: "slack", name: "Slack", status: "connected" }] })
  const bot = (await h.store.run({ type: "agent.create", agent: { name: "Juno", face: 0, kind: "mail", role: "", instructions: "Read mail", connections: { "gmail:home": "act" } } }))!.id!
  await Promise.all([
    h.store.run({ type: "connection.allow", connection: "gmail:work", agent: bot, access: "read" }),
    h.store.run({ type: "connection.allow", connection: "slack", agent: bot, access: "act" }),
  ])
  expect(h.error).not.toHaveBeenCalled()
  expect(h.core.store.need("agent", bot).tools).toEqual(["mail", "memory", "web", "apps"])
  expect(h.core.store.need("agent", bot).connections).toEqual([{ app: "gmail", key: "home", access: "write" }, { app: "gmail", key: "work", access: "read" }, { app: "slack", access: "write" }])
  await h.store.run({ type: "connection.allow", connection: "gmail:home", agent: bot })
  expect(h.read().connections.map((c) => [c.id, c.allowed[bot], c.allowed.remy])).toEqual([["gmail:home", undefined, "act"], ["gmail:work", "read", "act"], ["slack", "act", "act"]])
})

it("tells Remy what was on screen, apart from his words", async () => {
  const h = await open()
  await h.connect()
  const about = { kind: "mail" as const, id: "m1", label: "Kitchen quote", account: "home" }
  const id = await h.start("Draft a reply", { about })
  await h.start("Catch me up", { about: { kind: "area", id: "home", label: "Home" } })
  expect(h.core.store.need("thread", id)).toMatchObject({ title: "Draft a reply", about })
  expect(h.read().threads.map((t) => t.about?.id)).toEqual(expect.arrayContaining(["m1", undefined]))
})

it("waits for Stop to be confirmed, and names what wasn't in time", async () => {
  const h = await open()
  await h.connect()
  const going = await h.start("Long job"), waiting = await h.start("Not started")
  h.core.change((work) => work.moveRun(h.runOf(going).id, "running"))
  const stopping = h.store.run({ type: "stop" })
  await vi.waitFor(() => expect(h.read().threads.find((t) => t.id === going)?.step).toBe("Stopping"))
  expect(h.read().threads.find((t) => t.id === waiting)?.state).toBe("stopped")
  h.core.change((work) => work.moveRun(h.runOf(going).id, "stopped"))
  expect(await stopping).toEqual({ unconfirmed: [] })

  const stuck = await h.start("Stuck job")
  h.core.change((work) => work.moveRun(h.runOf(stuck).id, "running"))
  await settle()
  vi.useFakeTimers()
  const late = h.store.run({ type: "stop" })
  await vi.advanceTimersByTimeAsync(5_000)
  vi.useRealTimers()
  expect(await late).toEqual({ unconfirmed: [stuck] })
})

it("shows a pull request and how much changed from what the run made", async () => {
  const h = await open()
  await h.connect()
  const id = await h.start("Ship it")
  const made = (result: Partial<Result>) => h.core.change(() => h.core.store.add("result", { id: "res_" + result.kind, thread: id, run: h.runOf(id).id, ...result }))
  made({ kind: "diff", title: "Changes", stats: { files: 2, added: 17, removed: 2 } })
  made({ kind: "pull_request", title: "Reconnect at once", url: "https://github.com/HunchoBarney/remy/pull/512", pull_request: { state: "open", checks: "failing" } })
  await vi.waitFor(() => expect(h.read().threads[0]).toMatchObject({ added: 17, removed: 2, pull: { number: 512, state: "open", checks: [{ state: "fail" }] } }))
})

it("marks a conversation unread only when something came while he wasn't looking", async () => {
  const h = await open()
  await h.connect()
  await settle()
  const id = await h.start("Research flights")
  const close = h.source.open(id)
  await settle()
  close()
  h.core.change((work) => { const run = h.runOf(id); work.moveRun(run.id, "running"); work.say(id, "Found 3.", "agent", run); work.moveRun(run.id, "done") })
  await vi.waitFor(() => expect(h.read().threads[0].unread).toBe(true))
  h.source.open(id)
  await vi.waitFor(() => expect(h.read().threads[0].unread).toBeFalsy())
})

it("shows nothing of one home in the next", async () => {
  const h = await open()
  await h.connect()
  const id = await h.start("Private plan")
  h.source.open(id)
  h.push({ type: "snapshot.clear" })
  expect(JSON.stringify([h.read(), h.source.entries(id)])).not.toContain("Private plan")
})
