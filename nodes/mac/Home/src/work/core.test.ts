import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { Inbound, Outbound } from "@/bridge/types"
import { Words } from "@/bridge/words"
import { sendDraft, type Draft } from "@/lib/draft"
import { lineAt } from "@/lib/line"
import type { CoreChange, CoreInbound, CoreObjects, CoreOutbound, PlanDraftPiece, Request, Result, Run } from "../../../../../brain/src/core-contract"
import { CORE, CoreSource } from "./core"
import { atWork, type Entry } from "./model"
import * as from from "./from-core"
import { UNSURE } from "./refused"
import { rememberFolder } from "./start-folder"
import { WorkStore } from "./store"

const sight = vi.hoisted(() => {
  let shown = true
  const told = new Set<(shown: boolean) => void>()
  return {
    look: (now: boolean) => { shown = now; told.forEach((fn) => fn(now)) },
    awake: { isShown: () => shown, onShown: (fn: (shown: boolean) => void) => { told.add(fn); fn(shown); return () => told.delete(fn) } },
  }
})
vi.mock("@/hooks/use-awake", () => sight.awake)

/** Agents themselves never run here, so the package that runs them isn't needed. */
vi.mock("@openai/agents", () => ({ Agent: class {}, Runner: class {}, OpenAIResponsesModel: class {} }))

/** The parts of the brain's core this test drives. It is loaded by path, so Home's types never have to cover the brain's. */
interface Work {
  createProject(draft: { name: string; repos?: { repo: string }[]; folders?: CoreObjects["project"]["folders"] }): { id: string }
  placeFolder(runner: string, place: { folder: string; name: string; repo?: string }): void
  createThread(draft: { issue?: string; title?: string; parent?: string; project?: string; runner?: string }): { id: string }
  createIssue(draft: { title: string }): { id: string }
  startRun(thread: string, draft: { text: string; parent?: string }): Run
  again(run: Run): void
  createAgent(draft: { name: string; instructions: string }, old?: string): { id: string }
  dispatch(run: Run): void
  told(run: Run, instruction: string): void
  deleteThread(thread: string): void
  moveRun(run: string, state: Run["state"], more?: { reason?: string; cut?: true }): Run | undefined
  say(thread: string, text: string, from: "me" | "agent" | "other", run?: Run, who?: string): void
  ask(request: Partial<Request> & Pick<Request, "kind" | "title">): Request
  askToStart(run: Run): void
  plans: { drafted(plan: string, pieces: PlanDraftPiece[]): unknown }
}
interface Store {
  need<K extends keyof CoreObjects>(kind: K, id: string): CoreObjects[K]
  all<K extends keyof CoreObjects>(kind: K, filter?: object): CoreObjects[K][]
  add<K extends keyof CoreObjects>(kind: K, object: object): CoreObjects[K]
  set<K extends keyof CoreObjects>(kind: K, object: CoreObjects[K], set: Partial<CoreObjects[K]>): CoreObjects[K]
  remove(kind: keyof CoreObjects, id: string): void
  append(log: string, body: object, run?: string): void
  body(issue: string): string
}
interface Core {
  store: Store
  change<T>(run: (work: Work) => T): { value: T; changes: CoreChange[] }
  handle(message: unknown, from: string): CoreOutbound
  fetch(message: unknown): Promise<CoreOutbound>
  live(step: { log: string; run: string; step?: string; text?: string; from?: number }): void
  written(logs: string[]): object[]
}
const [load] = Object.values(import.meta.glob<{ Core: new (...args: unknown[]) => Core }>("../../../../../brain/src/core/core.ts"))

async function home(subscription = false) {
  const { Core } = await load()
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite")
  const db = new DatabaseSync(":memory:")
  const sql = { exec: (query: string, ...bound: never[]) => { const rows = db.prepare(query).all(...bound); return { toArray: () => rows } } }
  const transaction = <T>(work: () => T): T => { db.exec("BEGIN"); try { const value = work(); db.exec("COMMIT"); return value } catch (error) { db.exec("ROLLBACK"); throw error } }

  const listeners = new Set<(message: Inbound) => void>()
  let held: (() => void)[] | undefined
  let before: (message: CoreInbound) => void = () => {}
  let holdAnswer: (message: CoreInbound, reply: CoreOutbound) => boolean = () => false
  const push = (message: unknown) => listeners.forEach((l) => l(message as Inbound))
  const window = { logs: [] as string[], send: (message: CoreOutbound) => { if (mac.online) push(message) } }
  /** The Mac between them: it can lose the connection, or lose only the answers. */
  const mac = { online: false, deaf: false, sent: [] as CoreInbound[], runners: [] as { type: string; id?: string; runner?: string }[], record: [] as { type: string; id?: string; before?: number; activities?: string[] }[] }
  const core = new Core(sql, transaction, () => (mac.online ? [window] : []), { online: () => [], send: () => false }, undefined, subscription ? { billing: "api", schedules: false, wake: () => {} } : undefined)
  const client = new RemyClient({
    subscribe: (l) => { listeners.add(l); return () => { listeners.delete(l) } },
    send: (raw: Outbound) => {
      const message = raw as unknown as CoreInbound
      if (raw.type.startsWith("runners.")) return void mac.runners.push(raw)
      if (raw.type === "did.get" || raw.type === "activity.undo") return void mac.record.push(raw)
      if (!message.type.startsWith("core.")) return
      mac.sent.push(message)
      if (!mac.online) return queueMicrotask(() => push({ type: "error", id: message.id, error: "offline" }))
      const deliver = () => {
        before(message)
        if (message.type === "core.fetch" && "file" in message) return void core.fetch(message).then((reply) => { if (!mac.deaf) push(reply) })
        const reply = core.handle(message, "mac")
        if (message.type === "core.watch") window.logs = message.logs
        if (!mac.deaf && !holdAnswer(message, reply)) queueMicrotask(() => push(reply))
        if (message.type === "core.watch") for (const live of core.written(message.logs)) queueMicrotask(() => push({ type: "core.live", ...live }))
      }
      if (held) held.push(deliver)
      else deliver()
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
  /** The same change made on another device. */
  const elsewhere = (command: object) => {
    const reply = core.handle({ type: "core.change", command, key: crypto.randomUUID(), id: "phone" }, "phone")
    if (reply.type !== "core") throw new Error(JSON.stringify(reply))
    return reply
  }
  const hold = () => { held = [] }
  /** What is held so far, to deliver later than what follows it. */
  const take = () => held!.splice(0)
  const release = () => { const late = held; held = undefined; late?.forEach((deliver) => deliver()) }
  const runOf = (thread: string) => core.store.all("run", { thread }).at(0)!
  return { core, mac, client, source, store, error, stop, push, connect, drop, start, elsewhere, hold, take, release, before: (then: typeof before) => { before = then }, holdAnswer: (when: typeof holdAnswer) => { holdAnswer = when }, runOf, read: store.read }
}
/** Longer than the core holds changes to send them together. */
const settle = () => new Promise((done) => setTimeout(done, 70))
const said = (entries: Entry[] | undefined) => entries?.map((e) => (e.kind === "steps" ? e.label : "text" in e ? e.text : e.kind))
const stops: (() => void)[] = []
const open = async (...args: Parameters<typeof home>) => { const h = await home(...args); stops.push(h.stop); return h }
beforeEach(() => { const kept = new Map<string, string>(); vi.stubGlobal("localStorage", { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) }) })
afterEach(() => { vi.useRealTimers(); stops.splice(0).forEach((stop) => stop()); vi.unstubAllGlobals() })

it("loads a saved hosted receipt beyond the newest 50 runs with its own Earlier page", async () => {
  const h = await open()
  const id = h.core.change((work) => work.createThread({ title: "Weekend ideas" }).id).value
  const other = h.core.change((work) => work.createThread({ title: "Other chat" }).id).value
  const complete = (thread: string, n: number) => h.core.change((work) => {
    const run = work.startRun(thread, { text: "Check the list" })
    h.core.store.set("run", run, { sent: true, ...(n !== 1 && { usage: { input: 800 + n, cached: 43, output: 70, cents: 0.38 } }) })
    work.moveRun(run.id, "running")
    for (const step of ["look", "check"]) h.core.store.append(thread, { type: "step", step, title: step, state: "done" }, run.id)
    work.say(thread, "Answer " + n, "agent", run)
    work.moveRun(run.id, "done")
    return run.id
  }).value
  let clock = Date.now()
  const now = vi.spyOn(Date, "now").mockImplementation(() => ++clock)
  const runs: string[] = []
  let unrelated: string
  try {
    for (let n = 0; n <= 50; n++) runs.push(complete(id, n))
    unrelated = complete(other, 99)
  } finally { now.mockRestore() }

  const opened = h.core.handle({ type: "core.get", id: "read", query: { op: "read", kind: "thread", id } }, "mac")
  expect(opened.type).toBe("core")
  if (opened.type !== "core") throw new Error("Read refused")
  const recent = opened.changes!.flatMap((change) => change.kind === "run" && "object" in change ? [change.object.id] : [])
  expect(recent).toHaveLength(50)
  expect(recent).not.toContain(runs[0])

  await settle()
  await h.connect()
  h.source.open(id)
  const replies = () => h.source.entries(id)?.filter((entry) => entry.kind === "say")
  await vi.waitFor(() => expect(replies()?.at(-1)).toMatchObject({ text: "Answer 50", hostedUsage: { input: 850 } }))
  expect(replies()?.some(({ text }) => text === "Answer 0")).toBe(false)

  while (h.source.earlier(id)) {
    const earlier = h.source.earlier(id)!
    await Promise.all([earlier(), earlier()])
  }
  expect(replies()).toHaveLength(51)
  expect(replies()?.[0]).toMatchObject({ text: "Answer 0", hostedUsage: { input: 800, cached: 43, output: 70, cents: 0.38 } })
  expect(replies()?.[1]).toMatchObject({ text: "Answer 1" })
  expect(replies()?.[1].hostedUsage).toBeUndefined()
  for (const sent of h.mac.sent) {
    if (sent.type !== "core.get" || sent.query.op !== "events" || sent.query.before === undefined) continue
    const page = h.core.handle(sent, "mac")
    if (page.type !== "core") throw new Error("Page refused")
    const onPage = new Set(page.events?.flatMap(({ log, body, run }) => log === id && body.type === "message" && body.from === "agent" && run ? [run] : []))
    for (const [run] of page.hosted_usage ?? []) {
      expect(onPage.has(run)).toBe(true)
      expect(run).not.toBe(unrelated)
    }
  }
  const newest = h.core.handle({ type: "core.get", id: "last200", query: { op: "events", log: id, limit: 200 } }, "mac")
  expect(newest).toMatchObject({ type: "core", more: true })
  if (newest.type !== "core") throw new Error("Page refused")
  expect(newest.events).toHaveLength(200)
  expect(newest.events?.some(({ run }) => run === runs[0])).toBe(false)
  const reset = async (offline?: () => void) => {
    const start = h.mac.sent.length
    h.drop()
    offline?.()
    const { changes } = h.core.change(() => {
      for (let n = 0; n < 501; n++) h.core.store.add("contact", { id: crypto.randomUUID(), name: "Contact " + n, emails: [], phones: [] })
    })
    expect(changes).toHaveLength(501)
    await settle()
    await h.connect()
    const sync = h.mac.sent.slice(start).find((sent) => sent.type === "core.get" && sent.query.op === "sync")
    expect(sync).toBeDefined()
    expect(h.core.handle(sync!, "mac")).toMatchObject({ type: "core", reset: true })
    return start
  }
  expect(replies()?.[2]).toMatchObject({ text: "Answer 2", hostedUsage: { input: 802 } })
  const previous = h.source["hostedUsage"].get(id)
  expect(previous?.has(runs[0])).toBe(true)
  const start = await reset(() => {
    complete(id, 51)
    h.core.change(() => {
      const oldest = h.core.store.need("run", runs[0])
      h.core.store.set("run", oldest, { usage: { input: 1200, output: 92 } })
      h.core.store.remove("run", runs[2])
    })
  })
  await vi.waitFor(() => expect(replies()?.[0]).toMatchObject({ text: "Answer 0", hostedUsage: { input: 1200, output: 92 } }))
  expect(previous?.size).toBe(0)
  expect(h.source["hostedUsage"].get(id)).not.toBe(previous)
  expect(replies()?.[1].hostedUsage).toBeUndefined()
  expect(replies()?.[2]).toMatchObject({ text: "Answer 2" })
  expect(replies()?.[2].hostedUsage).toBeUndefined()
  expect(replies()?.at(-1)).toMatchObject({ text: "Answer 51", hostedUsage: { input: 851 } })
  const checks = h.mac.sent.slice(start).flatMap((sent) => sent.type === "core.get" && sent.query.op === "events" &&
    sent.query.before !== undefined && sent.query.after !== undefined ? [sent.query] : [])
  expect(checks).toHaveLength(1)
  expect(checks[0]).toMatchObject({ log: id, limit: expect.any(Number) })
  expect(checks[0].limit).toBeLessThanOrEqual(200)
  expect(checks[0].before! - checks[0].after!).toBeLessThanOrEqual(201)

  let delayed: CoreOutbound | undefined
  h.holdAnswer((sent, reply) => {
    if (delayed || sent.type !== "core.get" || sent.query.op !== "events" || sent.query.log !== id || reply.type !== "core" ||
        !reply.hosted_usage?.some(([run]) => run === runs[0])) return false
    delayed = reply
    return true
  })
  await reset()
  await vi.waitFor(() => expect(delayed).toBeDefined())
  expect(replies()?.[0]).toMatchObject({ text: "Answer 0" })
  expect(replies()?.[0].hostedUsage).toBeUndefined()
  h.core.change(() => h.core.store.remove("run", runs[0]))
  await settle()
  h.push(delayed)
  await settle()
  expect(replies()?.[0].hostedUsage).toBeUndefined()
  expect(replies()?.[1].hostedUsage).toBeUndefined()
  expect(replies()?.[2].hostedUsage).toBeUndefined()
  expect(replies()?.at(-1)).toMatchObject({ text: "Answer 51", hostedUsage: { input: 851 } })
})

it("evicts loaded hosted receipts for confirmed run and chat deletions, not unrelated receipts", async () => {
  const h = await open()
  const seed = (title: string) => h.core.change((work) => {
    const thread = work.createThread({ title }).id
    const runs = Array.from({ length: 52 }, (_, n) => {
      const run = work.startRun(thread, { text: "Check the list" })
      h.core.store.set("run", run, { sent: true, usage: { input: 800 + n, output: 70 } })
      work.moveRun(run.id, "running")
      work.say(thread, "Answer " + n, "agent", run)
      work.moveRun(run.id, "done")
      return run.id
    })
    return { thread, runs }
  }).value
  const a = seed("Weekend ideas"), b = seed("Other chat")
  const receipts = h.source["hostedUsage"]
  await settle()
  await h.connect()
  h.source.open(a.thread)
  h.source.open(b.thread)
  for (const { thread } of [a, b]) {
    await vi.waitFor(() => expect(h.source.earlier(thread)).toBeDefined())
    while (h.source.earlier(thread)) await h.source.earlier(thread)!()
  }
  const saved = receipts.get(a.thread)
  expect(saved?.get(a.runs[0])).toMatchObject({ input: 800 })
  expect(saved?.get(a.runs[1])).toMatchObject({ input: 801 })
  const other = receipts.get(b.thread)
  expect(other?.get(b.runs[0])).toMatchObject({ input: 800 })
  expect(h.source.entries(a.thread)?.some((entry) => entry.kind === "say" && entry.hostedUsage)).toBe(true)

  h.core.change(() => h.core.store.remove("run", a.runs[0]))
  await vi.waitFor(() => expect(saved?.has(a.runs[0])).toBe(false))
  expect(saved?.get(a.runs[1])).toMatchObject({ input: 801 })
  expect(receipts.get(b.thread)).toBe(other)
  expect(h.source["said"].has(a.thread)).toBe(false)

  h.elsewhere({ op: "thread.delete", thread: a.thread })
  await vi.waitFor(() => expect(receipts.get(a.thread)).toBeUndefined())
  expect(saved?.size).toBe(0)
  expect(other?.get(b.runs[0])).toMatchObject({ input: 800 })
  expect(receipts.get(b.thread)).toBe(other)
  h.source["forget"](b.thread)
  expect(receipts.get(b.thread)).toBeUndefined()
  expect(other?.size).toBe(0)
})

it.each(["Delete", "Forget"] as const)("%s drops a shown chat before its single delayed Earlier page returns", async (action) => {
  const h = await open()
  const { id, keep } = h.core.change((work) => {
    const id = work.createThread({ title: "Weekend ideas" }).id
    const keep = work.createThread({ title: "Keep this chat", ...(action === "Delete" && { parent: id }) }).id
    const run = work.startRun(id, { text: "Check the list" })
    h.core.store.set("run", run, { sent: true, usage: { input: 800, output: 70 } })
    work.moveRun(run.id, "running")
    work.say(id, "Older saved reply", "agent", run)
    work.moveRun(run.id, "done")
    for (let n = 0; n < 55; n++) work.say(id, "Newer reply " + n, "agent")
    work.say(keep, "Still here", "agent")
    return { id, keep }
  }).value
  await settle()
  await h.connect()
  h.source.open(id)
  h.source.open(keep)
  await vi.waitFor(() => expect(h.source.earlier(id)).toBeDefined())
  await vi.waitFor(() => expect(said(h.source.entries(keep))).toEqual(["Still here"]))

  let delayed: CoreOutbound | undefined
  h.holdAnswer((sent, reply) => {
    if (sent.type !== "core.get" || sent.query.op !== "events" || sent.query.log !== id || sent.query.before === undefined) return false
    delayed = reply
    return true
  })
  const start = h.mac.sent.length
  const pending = h.source.earlier(id)!()
  await vi.waitFor(() => expect(delayed).toMatchObject({ type: "core" }))
  expect(delayed).toMatchObject({ events: expect.arrayContaining([expect.objectContaining({ body: expect.objectContaining({ text: "Older saved reply" }) })]) })
  expect(said(h.source.entries(id))).not.toContain("Older saved reply")
  const copy = h.source["copy"], prepend = vi.spyOn(copy, "prepend")
  const hotCache = h.source["cache"]["recentLogs"]
  hotCache.set(id, copy.logs.get(id)!)
  hotCache.set(keep, copy.logs.get(keep)!)

  if (action === "Delete") h.elsewhere({ op: "thread.delete", thread: id })
  else h.core.change((work) => work.deleteThread(id))
  await vi.waitFor(() => expect(copy.get("thread", id)).toBeUndefined())
  h.push(delayed)
  await pending
  expect(prepend).not.toHaveBeenCalled()
  expect(copy.logs.has(id)).toBe(false)
  expect(hotCache.has(id)).toBe(false)
  expect(hotCache.has(keep)).toBe(true)
  expect(h.source.entries(id)).toBeUndefined()
  expect(h.source.earlier(id)).toBeUndefined()
  expect(h.source["hostedUsage"].get(id)).toBeUndefined()
  expect(said(h.source.entries(keep))).toEqual(["Still here"])
  expect(h.mac.sent.slice(start).filter((sent) => sent.type === "core.get" && sent.query.op === "events" &&
    sent.query.log === id && sent.query.before !== undefined)).toHaveLength(1)
})

it("does not start a log with a thread read that answered before deletion", async () => {
  const h = await open()
  const id = h.core.change((work) => {
    const thread = work.createThread({ title: "Weekend ideas" }).id
    work.say(thread, "Saved reply", "agent")
    return thread
  }).value
  await h.connect()
  let delayed: CoreOutbound | undefined
  h.holdAnswer((sent, reply) => {
    if (sent.type !== "core.get" || sent.query.op !== "read" || sent.query.kind !== "thread" || sent.query.id !== id) return false
    delayed = reply
    return true
  })
  h.source.open(id)
  await vi.waitFor(() => expect(delayed).toMatchObject({ type: "core", events: expect.any(Array) }))
  const copy = h.source["copy"], begin = vi.spyOn(copy, "begin")
  h.elsewhere({ op: "thread.delete", thread: id })
  await vi.waitFor(() => expect(copy.get("thread", id)).toBeUndefined())
  h.push(delayed)
  await settle()
  expect(begin).not.toHaveBeenCalled()
  expect(copy.logs.has(id)).toBe(false)
  expect(h.source.entries(id)).toBeUndefined()
})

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

it("tells nobody of steps and words while the window is out of sight, but does of what ends, and has all of it when he is back", async () => {
  const h = await open()
  await h.connect()
  const id = await h.start("Find the lease")
  h.source.open(id)
  await settle()
  const run = h.runOf(id), look = sight.look
  h.core.change((work) => work.moveRun(run.id, "running"))
  h.core.live({ log: id, run: run.id, step: "Looking in Gmail" })
  await vi.waitFor(() => expect(h.read().threads[0].step).toBe("Looking in Gmail"))
  const pause = () => new Promise((done) => setTimeout(done, 250))
  await pause()
  const told = vi.fn(), off = h.source.subscribe(told)
  look(false)
  h.core.live({ log: id, run: run.id, step: "Reading Dana’s email" })
  h.core.live({ log: id, run: run.id, text: "It’s in Dana’s" })
  await pause()
  expect(told).not.toHaveBeenCalled()
  look(true)
  expect(told).toHaveBeenCalledOnce()
  expect(h.read().threads[0].step).toBe("Reading Dana’s email")
  expect(said(h.source.entries(id))!.at(-1)).toBe("It’s in Dana’s")
  look(false)
  h.core.change((work) => work.moveRun(run.id, "done"))
  await vi.waitFor(() => expect(h.read().threads[0].state).toBe("done"))
  expect(told).toHaveBeenCalledTimes(2)
  look(true)
  off()
})

it("shows a reply while it is written: whole when he opens it halfway, once, and past his own words", async () => {
  const h = await open()
  await h.connect()
  const id = await h.start("Fix the login")
  const run = h.runOf(id)
  h.core.change((work) => work.moveRun(run.id, "running"))
  const write = (from: number, text: string) => h.core.live({ log: id, run: run.id, from, text })
  const shows = (...texts: string[]) => vi.waitFor(() => expect(said(h.source.entries(id))).toEqual(texts))
  write(0, "It’s in ")
  let leave = h.source.open(id)
  await shows("Fix the login", "It’s in ")
  write(8, "the form")
  h.core.change((work) => work.say(id, "Hurry", "me", run))
  await shows("Fix the login", "Hurry", "It’s in the form")
  write(16, ".")
  await shows("Fix the login", "Hurry", "It’s in the form.")

  leave()
  await settle()
  h.core.change((work) => work.say(id, "It’s in the form.", "agent", run))
  await settle()
  leave = h.source.open(id)
  await settle()
  await shows("Fix the login", "Hurry", "It’s in the form.")

  write(0, "Now ")
  await shows("Fix the login", "Hurry", "It’s in the form.", "Now ")
  h.drop()
  write(4, "it ")
  await h.connect()
  await shows("Fix the login", "Hurry", "It’s in the form.", "Now it ")
  write(7, "works")
  await shows("Fix the login", "Hurry", "It’s in the form.", "Now it works")
  write(4, "all works")
  await shows("Fix the login", "Hurry", "It’s in the form.", "Now all works")
  h.core.change((work) => { work.say(id, "Now it works.", "agent", run); work.moveRun(run.id, "stopped") })
  await shows("Fix the login", "Hurry", "It’s in the form.", "Now it works.", "Stopped")
  leave()
})

it("keeps a reply he is reading while the link is down, also when he leaves it and comes back, and goes on from there", async () => {
  const h = await open()
  await h.connect()
  const id = await h.start("Fix the login")
  const run = h.runOf(id)
  h.core.change((work) => work.moveRun(run.id, "running"))
  const write = (from: number, text: string) => h.core.live({ log: id, run: run.id, from, text })
  const shows = (...texts: string[]) => vi.waitFor(() => expect(said(h.source.entries(id))).toEqual(texts))
  /** Every state of the conversation he is shown, so nothing can go and come back between two looks. */
  const seen: ReturnType<typeof said>[] = []
  let last = ""
  h.source.subscribe(() => { const now = said(h.source.entries(id)) ?? []; if (JSON.stringify(now) !== last) (last = JSON.stringify(now), seen.push(now)) })
  const since = () => seen.splice(0)
  let leave = h.source.open(id)
  write(0, "It’s in ")
  await shows("Fix the login", "It’s in ")

  since()
  h.drop()
  await settle()
  expect(said(h.source.entries(id))).toEqual(["Fix the login", "It’s in "])
  leave()
  leave = h.source.open(id)
  expect(said(h.source.entries(id))).toEqual(["Fix the login", "It’s in "])
  write(8, "the form")
  await h.connect()
  await shows("Fix the login", "It’s in the form")
  write(16, ".")
  await shows("Fix the login", "It’s in the form.")
  expect(since()).toEqual([["Fix the login", "It’s in the form"], ["Fix the login", "It’s in the form."]])

  // It ended this message and began the next while the link was down.
  h.drop()
  h.core.change((work) => work.say(id, "It’s in the form.", "agent", run))
  write(0, "Now ")
  await h.connect()
  await shows("Fix the login", "It’s in the form.", "Now ")
  expect(since()).toEqual([["Fix the login", "It’s in the form.", "Now "]])

  // And here all of it.
  h.drop()
  h.core.change((work) => { work.say(id, "Now it works.", "agent", run); work.moveRun(run.id, "done") })
  await h.connect()
  await shows("Fix the login", "It’s in the form.", "Now it works.")
  await settle()
  expect(since()).toEqual([["Fix the login", "It’s in the form.", "Now it works."]])
  leave()
})

it("keeps the words when the servers restarted while the link is down, until the computer that writes them tells them again", async () => {
  const h = await open()
  await h.connect()
  const id = await h.start("Fix the login")
  const run = h.runOf(id)
  h.core.change((work) => work.moveRun(run.id, "running"))
  const write = (from: number, text: string) => h.core.live({ log: id, run: run.id, from, text })
  const shows = (...texts: string[]) => vi.waitFor(() => expect(said(h.source.entries(id))).toEqual(texts))
  const seen: ReturnType<typeof said>[] = []
  let last = ""
  h.source.subscribe(() => { const now = said(h.source.entries(id)) ?? []; if (JSON.stringify(now) !== last) (last = JSON.stringify(now), seen.push(now)) })
  /** A restart keeps none of what was being written. */
  const restart = () => { h.drop(); (h.core as unknown as { writing: Map<string, unknown> }).writing.clear() }
  const leave = h.source.open(id)
  write(0, "It’s in ")
  await shows("Fix the login", "It’s in ")

  seen.splice(0)
  restart()
  await h.connect()
  await settle()
  write(0, "It’s in the form")
  await shows("Fix the login", "It’s in the form")
  expect(seen.splice(0)).toEqual([["Fix the login", "It’s in the form"]])

  restart()
  await h.connect()
  await settle()
  h.core.change((work) => work.say(id, "It’s in the form.", "agent", run))
  await shows("Fix the login", "It’s in the form.")
  write(0, "Now ")
  await shows("Fix the login", "It’s in the form.", "Now ")
  expect(seen.splice(0)).toEqual([["Fix the login", "It’s in the form."], ["Fix the login", "It’s in the form.", "Now "]])

  // It ended that message meanwhile, and nothing of the next is known.
  restart()
  h.core.change((work) => work.say(id, "Now it works.", "agent", run))
  await h.connect()
  await settle()
  expect(seen.splice(0)).toEqual([["Fix the login", "It’s in the form.", "Now it works."]])
  leave()
})

it("keeps the words when he stops a reply while the link is down, also in a conversation he left then", async () => {
  const h = await open()
  await h.connect()
  const id = await h.start("Fix the login")
  const run = h.runOf(id)
  h.core.change((work) => { work.moveRun(run.id, "running"); h.core.store.set("run", h.core.store.need("run", run.id), { sent: true } as never) })
  let leave = h.source.open(id)
  h.core.live({ log: id, run: run.id, from: 0, text: "It’s in " })
  await vi.waitFor(() => expect(said(h.source.entries(id))).toEqual(["Fix the login", "It’s in "]))
  h.drop()
  h.source.stopping()([id])
  expect(said(h.source.entries(id))).toEqual(["Fix the login", "It’s in ", "Stopped"])
  leave()
  h.core.change((work) => { work.say(id, "It’s in ", "agent", run); work.moveRun(run.id, "stopped") })
  await h.connect()
  leave = h.source.open(id)
  expect(said(h.source.entries(id))!.slice(0, 2)).toEqual(["Fix the login", "It’s in "])
  await vi.waitFor(() => expect(said(h.source.entries(id))).toEqual(["Fix the login", "It’s in ", "Stopped"]))
  leave()
})

it("keeps the words he has read while a conversation catches up, when he comes back to it, opens it twice or misses a line", async () => {
  const h = await open()
  await h.connect()
  const id = await h.start("Fix the login")
  const run = h.runOf(id)
  h.core.change((work) => work.moveRun(run.id, "running"))
  const write = (from: number, text: string) => h.core.live({ log: id, run: run.id, from, text })
  const shows = (...texts: string[]) => vi.waitFor(() => expect(said(h.source.entries(id))).toEqual(texts))
  const seen: ReturnType<typeof said>[] = []
  let last = ""
  const see = () => { const now = said(h.source.entries(id)) ?? []; if (JSON.stringify(now) !== last) (last = JSON.stringify(now), seen.push(now)) }
  h.source.subscribe(see)
  /** Longer than words wait for the screen, with every answer still on its way. */
  const slowly = async (act: () => void) => { h.hold(); act(); see(); await settle(); await new Promise((done) => setTimeout(done, 150)); h.release(); await settle() }
  let leave = h.source.open(id)
  write(0, "It’s in ")
  await shows("Fix the login", "It’s in ")

  seen.splice(0)
  leave()
  write(8, "the form")
  await settle()
  await slowly(() => { leave = h.source.open(id) })
  await shows("Fix the login", "It’s in the form")
  expect(seen.splice(0)).toEqual([["Fix the login", "It’s in the form"]])

  // It ended this message and began the next while he was away.
  leave()
  h.core.change((work) => work.say(id, "It’s in the form.", "agent", run))
  write(0, "Now ")
  await settle()
  await slowly(() => { leave = h.source.open(id) })
  await shows("Fix the login", "It’s in the form.", "Now ")
  expect(seen.splice(0)).toEqual([["Fix the login", "It’s in the form.", "Now "]])

  let also = () => {}
  await slowly(() => { also = h.source.open(id) })
  also()
  expect(seen.splice(0)).toEqual([])

  // The link comes back slowly.
  h.drop()
  write(4, "it ")
  h.hold()
  await h.connect()
  await new Promise((done) => setTimeout(done, 150))
  h.release()
  await shows("Fix the login", "It’s in the form.", "Now it ")
  expect(seen.splice(0)).toEqual([["Fix the login", "It’s in the form.", "Now it "]])

  // The end of this message came, but the line before it was lost.
  h.mac.online = false
  h.core.change((work) => work.say(id, "Thanks", "me"))
  await settle()
  h.mac.online = true
  await slowly(() => h.core.change((work) => work.say(id, "Now it works.", "agent", run)))
  await shows("Fix the login", "It’s in the form.", "Thanks", "Now it works.")
  expect(seen.splice(0)).toEqual([["Fix the login", "It’s in the form.", "Thanks", "Now it works."]])
  leave()
})

it("shows a line that came while the answer with the ones before it was on its way", async () => {
  const h = await open()
  await h.connect()
  const id = await h.start("Fix the login")
  const leave = h.source.open(id)
  await settle()
  leave()
  h.core.change((work) => work.say(id, "Found it.", "agent", h.runOf(id)))
  await settle()
  let late: unknown
  h.before((message) => { if (message.type === "core.get" && message.query.op === "events" && !late) (late = h.core.handle(message, "mac"), h.mac.deaf = true) })
  h.source.open(id)
  expect(late).toBeDefined()
  h.mac.deaf = false
  h.core.change((work) => work.say(id, "Fixed it.", "agent", h.runOf(id)))
  await settle()
  h.push(late)
  await vi.waitFor(() => expect(said(h.source.entries(id))).toEqual(["Fix the login", "Found it.", "Fixed it."]))
})

it("loads an issue's own finished work, however far down his conversations it is", async () => {
  const h = await open()
  const issue = h.elsewhere({ op: "issue.create", issue: { title: "Fix the login" } }).made!
  const old = h.elsewhere({ op: "thread.create", issue, text: "Work on this issue." }).made!
  h.core.change((work) => { work.moveRun(h.runOf(old).id, "running"); work.moveRun(h.runOf(old).id, "done"); h.core.store.set("thread", h.core.store.need("thread", old), { last_at: 1 }) })
  for (let n = 0; n < 60; n++) h.elsewhere({ op: "run.stop", thread: h.elsewhere({ op: "thread.create", text: "Later " + n }).made! })
  // What the brain was still holding to tell its windows goes out before this one is there.
  await new Promise((done) => setTimeout(done, 500))
  await h.connect()
  expect(h.read().threads.some((t) => t.id === old)).toBe(false)
  h.source.open(issue)
  await vi.waitFor(() => expect(h.read().threads.find((t) => t.id === old)).toMatchObject({ issue, state: "done" }))
})

it("shows the brain's record of what was done, adding only the receipts it never has, and reads and undoes its rows", async () => {
  const h = await open()
  await h.connect([CORE, "did.get"])
  const bot = h.core.change((work) => work.createAgent({ name: "Coder", instructions: "Code" }, "old-bot")).value.id
  await settle()
  const row = (id: string, at: number, more: object = {}) => ({ id, at, agent: "remy", text: `Row ${id}`, state: "done", ...more })
  h.push({ type: "activity", item: { id: "turn-1", at: 4000, app: "gmail", text: "Done: Gmail: reply to thread (message body ZEBRA)", undoable: false } })
  h.push({ type: "activity", item: { id: "mac-1", at: 3000, app: "Calendar", text: "Moved an event", undoable: false } })
  h.push({ type: "did", id: h.mac.record[0].id, items: [row("core:a", 5000, { agent: "old-bot", item: { kind: "agent", id: "old-bot" }, undo: true }), row("core:b", 2000, { state: "failed" })], more: true })
  const shown = () => h.read().did.map((d) => [d.id, d.agent, d.state])
  await vi.waitFor(() => expect(shown()).toEqual([["core:a", bot, "done"], ["mac-1", "remy", undefined], ["core:b", "remy", "failed"]]))
  expect(h.read().did[0].item).toEqual({ kind: "agent", id: bot })
  expect(JSON.stringify(h.read().did)).not.toContain("ZEBRA")
  expect(h.read().moreDid).toBe(true)
  h.source.olderDid()
  expect(h.mac.record.at(-1)).toMatchObject({ type: "did.get", before: 2000 })
  h.push({ type: "did", id: h.mac.record.at(-1)!.id, items: [row("core:c", 1000)], more: false })
  await vi.waitFor(() => expect(shown().at(-1)).toEqual(["core:c", "remy", "done"]))
  expect(h.read().moreDid).toBe(false)
  const undone = h.store.run({ type: "did.undo", did: "core:a" })
  expect(h.mac.record.at(-1)).toMatchObject({ type: "activity.undo", activities: ["core:a"] })
  h.push({ type: "undone", id: h.mac.record.at(-1)!.id, undone: ["core:a"] })
  await undone
  expect(h.error).not.toHaveBeenCalled()
})

it("shows no receipt that can hold his words, even without a record, and no unchecked add as done", async () => {
  const h = await open()
  await h.connect([CORE])
  h.push({ type: "activity", item: { id: "turn-1", at: 2000, app: "gmail", text: "Replied to Sam: \"ZEBRA\"", undoable: false } })
  h.push({ type: "activity", item: { id: "mac-1", at: 1000, app: "Calendar", text: "Added an event", undoable: false, verified: false } })
  await vi.waitFor(() => expect(h.read().did.map((d) => [d.id, d.state])).toEqual([["mac-1", "unconfirmed"]]))
})

it("reads the newest page again when that is what failed", async () => {
  const h = await open()
  await h.connect([CORE, "did.get"])
  h.push({ type: "did", id: h.mac.record[0].id, items: [{ id: "a", at: 2000, agent: "remy", text: "Row a", state: "done" }], more: true })
  h.client.loadDid()
  h.push({ type: "error", id: h.mac.record.at(-1)!.id!, error: "Couldn't read that." })
  await vi.waitFor(() => expect(h.read().didError).toBeTruthy())
  h.source.olderDid()
  expect(h.mac.record).toHaveLength(3)
  expect(h.mac.record.at(-1)).not.toHaveProperty("before")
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

it("keeps the lines of the conversations he left last, also the older ones he read, and reads only what is new when he is back", async () => {
  const h = await open()
  await h.connect()
  const id = await h.start("Line 0")
  const say = (from: number, to: number) => h.core.change((work) => { for (let n = from; n <= to; n++) work.say(id, "Line " + n, "me") })
  say(1, 119)
  let leave = h.source.open(id)
  await vi.waitFor(() => expect(h.source.entries(id)?.length).toBeGreaterThan(0))
  while (h.source.earlier(id)) await h.source.earlier(id)!()
  expect(said(h.source.entries(id))).toHaveLength(120)
  leave()
  await settle()
  expect(said(h.source.entries(id))).toHaveLength(120)
  say(120, 121)
  await settle()
  h.mac.sent.length = 0
  leave = h.source.open(id)
  await vi.waitFor(() => expect(said(h.source.entries(id))).toEqual(Array.from({ length: 122 }, (_, n) => "Line " + n)))
  expect(h.mac.sent.filter((m) => m.type === "core.get" && m.query.op === "read")).toEqual([])
  leave()
  for (let n = 0; n < 8; n++) {
    const other = await h.start("Other " + n), away = h.source.open(other)
    await vi.waitFor(() => expect(said(h.source.entries(other))).toEqual(["Other " + n]))
    away()
  }
  expect(h.source.entries(id)).toBeUndefined()
})

it("reads a conversation he left whole again after the servers started him over, with all that belongs to it", async () => {
  const h = await open()
  await h.connect()
  const id = await h.start("Send the mail")
  h.core.change((work) => { const run = h.runOf(id); work.moveRun(run.id, "running"); work.say(id, "Sent.", "agent", run); work.moveRun(run.id, "done") })
  const leave = h.source.open(id)
  await vi.waitFor(() => expect(said(h.source.entries(id))).toEqual(["Send the mail", "Sent."]))
  leave()
  h.drop()
  await new Promise((done) => setTimeout(done, 5))
  h.core.change((work) => { for (let n = 0; n < 70; n++) work.createThread({ title: "Newer " + n }) })
  vi.spyOn(h.core.store as unknown as { since(revision: number): unknown }, "since").mockReturnValue(undefined)
  await h.connect()
  await vi.waitFor(() => expect(h.read().threads.length).toBeGreaterThan(0))
  expect(h.read().threads.some((t) => t.id === id)).toBe(false)
  h.source.open(id)
  await vi.waitFor(() => expect(h.read().threads.find((t) => t.id === id)).toMatchObject({ state: "done" }))
  expect(said(h.source.entries(id))).toEqual(["Send the mail", "Sent."])
})

it("puts words still being written after the lines that came while he was away", async () => {
  const h = await open()
  await h.connect()
  const id = await h.start("Write")
  const leave = h.source.open(id)
  await vi.waitFor(() => expect(said(h.source.entries(id))).toEqual(["Write"]))
  leave()
  h.core.change((work) => { const run = h.runOf(id); work.moveRun(run.id, "running"); work.say(id, "First answer", "agent", run) })
  const seen = new Set<string>()
  h.source.subscribe(() => seen.add(JSON.stringify(said(h.source.entries(id)))))
  h.hold()
  h.source.open(id)
  h.push({ type: "core.live", log: id, run: h.runOf(id).id, text: "Second ans", from: 0 })
  await settle()
  await new Promise((done) => setTimeout(done, 100))
  h.release()
  await vi.waitFor(() => expect(said(h.source.entries(id))).toEqual(["Write", "First answer", "Second ans"]))
  expect([...seen]).not.toContain(JSON.stringify(["Write", "Second ans"]))
})

it("says why a run waits, and goes on with one that was cut off once, however often he presses", async () => {
  const h = await open()
  await h.connect()
  const id = await h.start("Fix the cart")
  h.source.open(id)
  const run = h.runOf(id), reason = "Remy closed while this was running."
  h.core.change(() => h.core.store.set("run", run, { reason: "Other tasks are running · 2nd in line" }))
  await vi.waitFor(() => expect(h.read().threads[0]).toMatchObject({ state: "queued", step: "Other tasks are running · 2nd in line" }))
  h.core.change((work) => work.moveRun(run.id, "running"))
  h.core.change((work) => work.moveRun(run.id, "stopped", { reason, cut: true }))
  await vi.waitFor(() => expect(h.read().threads[0]).toMatchObject({ state: "stopped", cut: run.id }))
  await vi.waitFor(() => expect(said(h.source.entries(id))).toEqual(["Fix the cart", reason]))
  const press = () => h.store.run({ type: "thread.say", thread: id, text: "Go on.", key: "go-on:" + run.id })
  await press()
  await press()
  await vi.waitFor(() => expect(said(h.source.entries(id))).toEqual(["Fix the cart", reason, "Go on."]))
  expect(h.core.store.all("run", { thread: id })).toHaveLength(2)
  expect(h.read().threads[0].cut).toBeUndefined()
})

it("goes on again with work that was cut off when he stopped that before it began", async () => {
  const h = await open()
  await h.connect()
  const id = await h.start("Fix the cart")
  const run = h.runOf(id), runs = () => h.core.store.all("run", { thread: id })
  h.core.change((work) => work.moveRun(run.id, "running"))
  h.core.change((work) => work.moveRun(run.id, "stopped", { reason: "Remy closed while this was running.", cut: true }))
  const cut = () => h.read().threads[0].cut
  const press = () => h.store.run({ type: "thread.say", thread: id, text: "Go on.", key: "go-on:" + cut() })
  await vi.waitFor(() => expect(cut()).toBeTruthy())
  await press()
  await vi.waitFor(() => expect(cut()).toBeUndefined())
  h.elsewhere({ op: "run.stop", run: runs()[0].id })
  await vi.waitFor(() => expect(cut()).toBeTruthy())
  await press()
  expect(runs().map((r) => r.state)).toEqual(["queued", "stopped", "stopped"])
})

it("names the task a row of the record is about, as it is called now, and nothing for one that is gone", async () => {
  const h = await open()
  await h.connect([CORE, "did.get"])
  const id = await h.start("Plan the trip")
  const row = (row: string, thread: string) => ({ id: row, at: 1000, agent: "remy", text: "Didn't finish what you asked", state: "failed", thread })
  h.push({ type: "did", id: h.mac.record[0].id, items: [row("core:a", id), row("core:b", "thread_gone")], more: false })
  const tasks = () => h.read().did.map((d) => d.task)
  await vi.waitFor(() => expect(tasks()).toEqual(["Plan the trip", undefined]))
  h.elsewhere({ op: "thread.update", thread: id, set: { title: "Lisbon in May" } })
  await vi.waitFor(() => expect(tasks()).toEqual(["Lisbon in May", undefined]))
})

it("shows a run that waits for his yes to start as waiting for him, until he gives it", async () => {
  const h = await open()
  await h.connect()
  const bot = h.elsewhere({ op: "agent.create", agent: { name: "Morning", instructions: "Say what is on", ask_always: true } }).made!
  const id = await h.start("What is on today?", { agent: bot })
  const shown = () => { const t = h.read().threads.find((t) => t.id === id)!; return [t.state, t.step] }
  await vi.waitFor(() => expect(shown()[0]).toBe("queued"))
  const run = h.runOf(id)
  h.core.change((work) => { work.askToStart(run); h.core.store.set("run", run, { reason: "Waiting for your OK." }) })
  await vi.waitFor(() => expect(h.read().requests).toHaveLength(1))
  expect(h.core.store.need("run", run.id).state).toBe("queued")
  expect(shown()).toEqual(["needs_you", "Waiting for your OK."])
  h.elsewhere({ op: "request.answer", request: h.read().requests[0].id, yes: true })
  await vi.waitFor(() => expect(h.read().requests).toEqual([]))
  expect(shown()[0]).toBe("queued")
})

it("makes a new row only of the task whose words changed: its name, his yes it waits for, or its computer gone", async () => {
  const h = await open()
  await h.connect([CORE, "did.get"])
  const id = await h.start("Plan the trip"), other = await h.start("Find the lease")
  const row = (row: string, thread: string) => ({ id: row, at: 1000, agent: "remy", text: "Didn't finish what you asked", state: "failed", thread })
  h.push({ type: "did", id: h.mac.record[0].id, items: [row("core:a", id), row("core:b", other)], more: false })
  await vi.waitFor(() => expect(h.read().did).toHaveLength(2))
  await settle()
  const rows = () => { const { threads, did } = h.read(); return { task: threads.find((t) => t.id === id)!, beside: threads.find((t) => t.id === other)!, did: did[0], didBeside: did[1] } }
  const changes = async (change: () => void, says: object) => {
    const was = rows()
    change()
    await vi.waitFor(() => expect(rows().task).toMatchObject(says))
    await settle()
    const now = rows()
    expect(now.task).not.toBe(was.task)
    expect(now.beside).toBe(was.beside)
    expect(now.didBeside).toBe(was.didBeside)
    return [was.did, now.did]
  }
  const run = h.runOf(id)
  const [unasked, asked] = await changes(() => h.core.change((work) => work.askToStart(run)), { state: "needs_you" })
  expect(asked).toBe(unasked)
  await changes(() => h.elsewhere({ op: "request.answer", request: h.read().requests[0].id, yes: true }), { state: "queued" })
  await changes(() => h.core.change((work) => work.moveRun(run.id, "running")), { state: "running" })
  await changes(() => h.core.change(() => h.core.store.set("run", h.core.store.need("run", run.id), { lost: true })), { lost: true, step: expect.stringContaining("is offline") })
  const [, named] = await changes(() => h.elsewhere({ op: "thread.update", thread: id, set: { title: "Lisbon in May" } }), { title: "Lisbon in May" })
  expect(named.task).toBe("Lisbon in May")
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
  h.source.open(id)
  await vi.waitFor(() => expect(h.source.entries(id)?.at(-1)).toMatchObject({ kind: "notice", text: "You answered: Which place? — Pizza" }))
  h.core.handle({ type: "core.change", id: "p", key: "from-his-phone", command: { op: "request.answer", request: yes.id, yes: false } }, "phone")
  await h.store.run({ type: "request.answer", request: yes.id, yes: true })
  expect(h.error).toHaveBeenCalledWith("That was already answered.")
  expect(h.core.store.need("request", yes.id).state).toBe("declined")
  expect(h.read().requests).toEqual([])
})

it("sends the words he changed with his yes, and keeps them when the email was answered on another device", async () => {
  const h = await open()
  await h.connect()
  const id = await h.start("Answer Mike")
  const run = h.runOf(id)
  h.core.change((work) => work.moveRun(run.id, "running"))
  const ask = (title: string) => h.core.change((work) => work.ask({ run: run.id, kind: "approval", title, yes: "Send", details: [{ label: "To", value: "mike@b.example" }, { label: "Message", value: "Hello" }], mail: { edit: "Message", about: { kind: "mail", id: "18t", label: "Friday?", account: "key" }, names: { "mike@b.example": "Mike" } } })).value
  const mine = ask("Reply to Mike"), other = ask("Reply to Mike again")
  await vi.waitFor(() => expect(h.read().requests).toHaveLength(2))
  const shown = (request: string) => h.read().requests.find((r) => r.id === request)
  expect(shown(mine.id)).toMatchObject({ kind: "send", mail: mine.mail })
  for (const { id } of [mine, other]) h.store.edit(shown(id)!, "Hello Mike")
  await h.store.run({ type: "request.answer", request: mine.id, yes: true, text: shown(mine.id)!.edited })
  expect(h.core.store.need("request", mine.id)).toMatchObject({ state: "approved", details: [{ label: "To", value: "mike@b.example" }, { label: "Message", value: "Hello Mike" }] })
  h.elsewhere({ op: "request.answer", request: other.id, yes: true })
  await h.store.run({ type: "request.answer", request: other.id, yes: true, text: "Hello Mike" })
  expect(h.error).toHaveBeenCalledWith("That was already answered.")
  expect(h.core.store.need("request", other.id).details[1].value).toBe("Hello")
  await vi.waitFor(() => expect(h.read().requests).toMatchObject([{ id: other.id, edited: "Hello Mike", closed: "Approved without your changes" }]))
})

it("keeps the words he changed when he says yes while Remy is offline", async () => {
  const h = await open(), words = new Words("home-a")
  await h.connect()
  const run = h.runOf(await h.start("Answer Mike"))
  h.core.change((work) => work.moveRun(run.id, "running"))
  h.core.change((work) => work.ask({ run: run.id, kind: "approval", title: "Reply to Mike", yes: "Send", details: [{ label: "To", value: "mike@b.example" }, { label: "Message", value: "Hello" }], mail: { edit: "Message" } } as never))
  await vi.waitFor(() => expect(h.read().requests).toHaveLength(1))
  const [asked] = h.read().requests, store = new WorkStore(h.source, () => {}, undefined, () => words)
  store.edit(asked, "Hello Mike")
  h.drop()
  await store.run({ type: "request.answer", request: asked.id, yes: true, text: "Hello Mike" })
  // By the next time he opens Remy it's over.
  const later = new WorkStore({ ...h.source, read: () => ({ ...h.read(), requests: [] }) } as never, () => {}, undefined, () => new Words("home-a"))
  expect(later.read().requests).toMatchObject([{ id: asked.id, edited: "Hello Mike" }])
})

it("starts the bot he gives an issue to, and leaves the issue alone when the bot can't start", async () => {
  const h = await open()
  await h.connect()
  const project = h.core.change((work) => work.createProject({ name: "remy", repos: [{ repo: "HunchoBarney/remy" }] })).value.id
  h.core.change(() => h.core.store.add("runner", { id: "dev_mac", name: "MacBook", kind: "mac", folders: [{ folder: "here", name: "remy" }], codex: "managed", engines: ["codex"], parallel: 4, online: true }))
  h.core.change((work) => work.placeFolder("dev_mac", { folder: "here", name: "remy", repo: "HunchoBarney/remy" }))
  await vi.waitFor(() => expect(h.read().coders).toHaveLength(1))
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
  await vi.waitFor(() => expect(said(h.source.entries(id!))).toEqual(["Work on this issue."]))
})

it("starts a task on the computer he picked", async () => {
  const h = await open()
  await h.connect()
  h.core.change(() => { for (const id of ["dev_mac", "dev_pc"]) h.core.store.add("runner", { id, name: id, kind: "mac", engines: ["codex"], parallel: 4, online: true }) })
  await vi.waitFor(() => expect(h.read().coders.map((c) => c.id).sort()).toEqual(["dev_mac", "dev_pc"]))
  for (const runner of ["dev_mac", "dev_pc"]) expect(h.runOf(await h.start("Fix it", { runner })).runner).toBe(runner)
})

it("holds what he says until the work before it is done, takes it back until then, and thinks as hard as he asks", async () => {
  const h = await open()
  await h.connect()
  h.core.change(() => h.core.store.add("runner", { id: "dev_mac", name: "Mac", kind: "mac", engines: ["codex"], parallel: 4, online: true }))
  await vi.waitFor(() => expect(h.read().coders).toHaveLength(1))
  const thread = await h.start("Fix it", { runner: "dev_mac", effort: "high" })
  const here = () => h.read().threads.find((t) => t.id === thread)!
  const first = h.runOf(thread)
  expect(here().effort).toBe("high")
  h.core.change((work) => { h.core.store.set("run", h.core.store.need("run", first.id), { sent: true }); work.moveRun(first.id, "running") })
  await settle()
  h.source.open(thread)
  await h.store.run({ type: "thread.say", thread, text: "Then write the notes", held: true })
  await h.store.run({ type: "thread.say", thread, text: "Then tell Ana", held: true })
  await settle()
  expect(here()).toMatchObject({ state: "running", run: first.id, held: [{ text: "Then write the notes" }, { text: "Then tell Ana" }] })
  await h.store.run({ type: "thread.unsay", thread, run: here().held![0].run })
  await settle()
  expect(here()).toMatchObject({ state: "running", held: [{ text: "Then tell Ana" }] })
  expect(h.source.entries(thread)).toMatchObject([{ text: "Fix it" }, { text: "Then write the notes", unsent: true }, { text: "Then tell Ana", run: here().held![0].run }])
  expect(h.source.entries(thread)![2]).not.toHaveProperty("unsent")
  await h.store.run({ type: "thread.set", thread, effort: null })
  await h.store.run({ type: "thread.set", thread, looks: true })
  await settle()
  expect(here().effort).toBeUndefined()
  expect(h.core.store.need("thread", thread).read_only).toBe(true)
  await h.store.run({ type: "thread.set", thread, looks: false })
  await settle()
  expect(here().looks).toBeUndefined()
  const next = here().held![0].run
  h.core.change((work) => { work.moveRun(first.id, "done"); h.core.store.set("run", h.core.store.need("run", next), { sent: true }); work.moveRun(next, "running") })
  await settle()
  expect(here().held).toBeUndefined()
  expect(await h.store.run({ type: "thread.unsay", thread, run: next })).toBeUndefined()
  expect(h.core.store.need("run", next).state).toBe("running")
})

it("starts work that only looks, so its run may change nothing", async () => {
  const h = await open()
  await h.connect()
  h.core.change(() => h.core.store.add("runner", { id: "dev_mac", name: "Mac", kind: "mac", engines: ["codex"], parallel: 4, online: true }))
  await vi.waitFor(() => expect(h.read().coders).toHaveLength(1))
  expect(h.runOf(await h.start("How does the queue work?", { runner: "dev_mac", looks: true })).access).toBe("read")
})

it("pins a chat, and puts one away with its helpers until he brings it back", async () => {
  const h = await open()
  const lead = h.elsewhere({ op: "thread.create", title: "Launch" }).made!
  const helper = h.core.change((work) => work.createThread({ title: "Helper", parent: lead })).value.id
  await h.connect()
  await h.store.run({ type: "thread.set", thread: lead, pinned: true })
  await settle()
  expect(h.read().threads.find((t) => t.id === lead)?.pinned).toBe(true)
  await h.store.run({ type: "thread.archive", threads: [lead, helper], away: true })
  await settle()
  expect(h.read().threads).toEqual([])
  h.drop()
  await h.connect()
  await h.source.away()
  expect(h.read().archived?.map((t) => t.title).sort()).toEqual(["Helper", "Launch"])
  await h.store.run({ type: "thread.archive", threads: [lead, helper], away: false })
  await settle()
  expect(h.read().threads.map((t) => t.title).sort()).toEqual(["Helper", "Launch"])
  expect(h.read().archived).toEqual([])
})

it("reads archived history and earlier messages without opening a live log or changing the thread", async () => {
  const h = await open()
  const { archived, active } = h.core.change((work) => {
    const project = work.createProject({ name: "Harbour library" }).id
    const archived = work.createThread({ project, title: "Return slots" }).id
    const active = work.createThread({ project, title: "Return slots" }).id
    for (let i = 1; i <= 52; i++) work.say(archived, "Note " + i, "me")
    return { archived, active }
  }).value
  h.elsewhere({ op: "thread.update", thread: archived, set: { archived: true } })
  await h.connect()
  await h.source.away()
  await settle()
  const mark = h.mac.sent.length
  const before = h.core.store.need("thread", archived)
  await expect(h.source.archiveHistory(active)).rejects.toThrow("isn’t available")
  const recent = await h.source.archiveHistory(archived)
  expect(recent.entries).toHaveLength(50)
  expect(recent.entries[0]).toMatchObject({ text: "Note 3" })
  const all = await recent.earlier!()
  expect(all.entries).toHaveLength(52)
  expect(all.entries[0]).toMatchObject({ text: "Note 1" })
  expect(all.entries.at(-1)).toMatchObject({ text: "Note 52" })
  expect(all.earlier).toBeUndefined()
  expect(h.mac.sent.slice(mark).filter(({ type }) => type === "core.watch" || type === "core.change")).toEqual([])
  expect(h.source.entries(archived)).toBeUndefined()
  expect(h.core.store.need("thread", archived)).toEqual(before)
  expect(h.read().archived?.map(({ id }) => id)).toEqual([archived])
})

it("fills archived result events beyond the latest 50 records without borrowing another thread’s result", async () => {
  const h = await open()
  const id = (i: number) => "res_" + String(i).padStart(3, "0")
  const thread = h.core.change((work) => {
    const project = work.createProject({ name: "Harbour library" }).id
    const thread = work.createThread({ project, title: "Return slots" }).id
    const other = work.createThread({ project, title: "Shelves" }).id
    const { store } = h.core
    for (let i = 1; i <= 52; i++) store.add("result", { id: id(i), thread, kind: "note", title: "Report " + i })
    store.add("result", { id: "res_other", thread: other, kind: "note", title: "Unrelated report" })
    const append = (result: string) => store.append(thread, { type: "result", result })
    append(id(1))
    append("res_removed")
    append("res_other")
    for (let i = 3; i <= 52; i++) append(id(i))
    append(id(2))
    return thread
  }).value
  h.elsewhere({ op: "thread.update", thread, set: { archived: true } })
  await h.connect()
  await h.source.away()
  await settle()
  const mark = h.mac.sent.length
  const controller = new AbortController()
  const recent = await h.source.archiveHistory(thread, controller.signal)
  expect(recent.entries).toHaveLength(50)
  expect(recent.entries.at(-1)).toMatchObject({ kind: "made", title: "Report 2" })
  h.hold()
  const abandoned = recent.earlier!()
  controller.abort()
  h.release()
  await expect(abandoned).rejects.toThrow("isn’t available")
  const reads = () => h.mac.sent.slice(mark).flatMap((m) => m.type === "core.get" && m.query.op === "read" && m.query.kind === "result" ? [m.query.id] : [])
  expect(reads()).toEqual([id(2)])
  const reopened = await h.source.archiveHistory(thread)
  const all = await reopened.earlier!()
  expect(all.entries).toHaveLength(54)
  const missing = { kind: "notice", text: "This result isn’t available." }
  expect(all.entries.slice(0, 4)).toMatchObject([{ kind: "made", title: "Report 1" }, missing, missing, { kind: "made", title: "Report 3" }])
  expect(all.entries.at(-1)).toMatchObject({ kind: "made", title: "Report 2" })
  expect(all.earlier).toBeUndefined()
  expect(reads()).toEqual([id(2), id(2), id(1), "res_removed", "res_other"])
  expect(h.mac.sent.slice(mark).filter(({ type }) => type !== "core.get")).toEqual([])
  expect(h.source.entries(thread)).toBeUndefined()
})

/** A goal at work on his Mac with one helper that works for it. */
const goal = async () => {
  const h = await open()
  await h.connect()
  h.core.change(() => h.core.store.add("runner", { id: "dev_mac", name: "Mac", kind: "mac", engines: ["codex"], parallel: 4, online: true }))
  const project = h.core.change((work) => work.createProject({ name: "remy", repos: [{ repo: "HunchoBarney/remy" }] })).value.id
  const at = (title: string, parent?: { thread: string; run: string }) => h.core.change((work) => {
    const thread = work.createThread({ title, project, runner: "dev_mac", ...(parent && { parent: parent.thread }) }).id
    const run = work.startRun(thread, { text: title, parent: parent?.run }).id
    h.core.store.set("run", h.core.store.need("run", run), { sent: true })
    work.moveRun(run, "running")
    return { thread, run }
  }).value
  const lead = at("Launch"), helper = at("Notes", lead)
  await settle()
  return { ...h, project, lead, helper, shown: (id: string) => h.read().threads.find((t) => t.id === id) }
}

it("keeps a helper in its goal while a message waits there, and a Stop on the goal ends that message too", async () => {
  const h = await goal()
  await h.store.run({ type: "thread.say", thread: h.helper.thread, text: "Then tell Ana", held: true })
  await settle()
  expect(h.shown(h.helper.thread)).toMatchObject({ detached: false, held: [{ text: "Then tell Ana" }] })
  const stopped = h.store.run({ type: "stop", thread: h.lead.thread })
  await settle()
  h.core.change((work) => { work.moveRun(h.helper.run, "stopped"); work.moveRun(h.lead.run, "stopped") })
  await stopped
  await settle()
  expect(h.core.store.all("run", { thread: h.helper.thread }).map((run) => run.state)).toEqual(["stopped", "stopped"])
  expect(h.shown(h.helper.thread)?.held).toBeUndefined()
})

it("says what the work going on may do, whatever he chose for the next", async () => {
  const h = await goal()
  await h.store.run({ type: "thread.set", thread: h.lead.thread, looks: true })
  await settle()
  expect(h.shown(h.lead.thread)).toMatchObject({ looks: true, looking: false })
})

it("never says words weren't sent when the brain only starts the same work over", async () => {
  const h = await goal(), { thread, run } = h.lead
  h.source.open(thread)
  h.core.change((work) => work.moveRun(run, "done"))
  await h.store.run({ type: "thread.say", thread, text: "Also the tests" })
  const waits = h.core.store.all("run", { thread, state: ["queued"] })[0]
  h.core.change((work) => work.dispatch(h.core.store.need("run", waits.id)))
  h.core.change((work) => work.again(h.core.store.need("run", waits.id)))
  h.core.change((work) => work.moveRun(waits.id, "stopped"))
  await settle()
  const next = h.core.store.all("run", { thread, state: ["queued"] })[0].id
  const words = h.source.entries(thread)!.find((e) => "text" in e && e.text === "Also the tests")
  expect(words).toMatchObject({ run: next })
  expect(words).not.toHaveProperty("unsent")
})

it("opens with what he pinned, finds a goal's old helpers, and lists all he put away, however long ago", async () => {
  const h = await open()
  const project = h.core.change((work) => work.createProject({ name: "remy" })).value.id
  const make = (title: string, parent?: string) => h.core.change((work) => work.createThread({ title, parent, project })).value.id
  const away = (thread: string) => h.elsewhere({ op: "thread.update", thread, set: { archived: true } })
  const lead = make("Old goal"), helper = make("Old helper", lead), under = make("Its helper", helper), own = make("His own", lead)
  h.core.change((work) => { const from = work.startRun(lead, { text: "Go" }); work.startRun(helper, { text: "Help", parent: from.id }); work.startRun(own, { text: "For me" }); for (const run of h.core.store.all("run")) work.moveRun(run.id, "stopped") })
  h.elsewhere({ op: "thread.update", thread: lead, set: { pinned: true } })
  away(make("Put away first"))
  await new Promise((done) => setTimeout(done, 5))
  for (let i = 0; i < 200; i++) (i < 61 ? make("New " + i) : undefined, away(make("Away " + i)))
  await settle()
  await h.connect()
  await settle()
  const has = (id: string) => h.read().threads.find((t) => t.id === id)
  expect([lead, helper, under, own].map((id) => Boolean(has(id)))).toEqual([true, false, false, false])
  await h.source.helpers(lead)
  expect([helper, under, own].map((id) => has(id)?.detached)).toEqual([false, false, true])
  await h.source.away()
  expect(h.read().archived!.map((t) => t.title)).toContain("Put away first")
}, 20_000)

it("starts an issue on the same computer a message would, and not at all while none can code", async () => {
  const h = await open()
  await h.connect()
  const project = h.core.change((work) => work.createProject({ name: "remy", repos: [{ repo: "HunchoBarney/remy" }] })).value.id
  const issue = (await h.store.run({ type: "issue.create", title: "Fix reconnect", patch: { project } }))!.id!
  const press = { type: "issue.update", issue, patch: { assignee: "remy", state: "doing" } } as const
  expect(await h.store.run(press)).toBeUndefined()
  expect(h.error).toHaveBeenLastCalledWith("None of your computers is set up for coding yet.")
  expect(h.core.store.all("thread")).toEqual([])
  expect(h.read().issues.find((i) => i.id === issue)).toMatchObject({ state: "todo" })
  h.core.change(() => { for (const id of ["dev_mac", "rnr_away"]) h.core.store.add("runner", { id, name: id, kind: id === "dev_mac" ? "mac" : "pc", folders: [{ folder: "here", name: "remy" }], codex: id === "dev_mac" ? "managed" : undefined, engines: ["codex"], parallel: 4, online: id === "dev_mac" }) })
  h.core.change((work) => work.placeFolder("dev_mac", { folder: "here", name: "remy", repo: "HunchoBarney/remy" }))
  await vi.waitFor(() => expect(h.read().coders).toHaveLength(2))
  expect(h.runOf((await h.store.run(press))!.id!).runner).toBe("dev_mac")
})

it("gives a bot an issue's words as the issue, never as his", async () => {
  const h = await open()
  await h.connect()
  const issue = h.elsewhere({ op: "issue.import", issues: [{ title: "Review next month's expenses", source: { app: "tracker", id: "123" } }] }).imported![0].issue
  await settle()
  const id = (await h.store.run({ type: "issue.update", issue, patch: { assignee: "remy", state: "doing" } }))!.id!
  h.source.open(id)
  await vi.waitFor(() => expect(h.source.entries(id)).toMatchObject([{ kind: "you", text: "Work on this issue." }]))
  expect(h.runOf(id)).toMatchObject({ issue, title: "Review next month's expenses" })
})

it.each(["done", "canceled"])("assigns a %s issue without retrying a rejected instructions draft", async (state) => {
  const h = await sharedBot()
  const issue = h.elsewhere({ op: "issue.create", issue: { title: "Check prices", state } }).made!
  await settle()
  const words = new Words(), place = "bot:" + h.id + ":instructions"
  const store = new WorkStore(h.source, h.error, undefined, () => words)
  const draft = { text: "Ask first.", was: h.bot().instructions }
  sendDraft(words, place, draft, Promise.resolve(false))
  await words.get<Draft>(place)!.sending
  expect(await store.run({ type: "issue.update", issue, patch: { assignee: h.id } })).toBeDefined()
  expect(h.mac.sent.flatMap(m => m.type === "core.change" ? [m.command] : [])).toEqual([{ op: "issue.update", issue, set: { assignee: { agent: h.id } } }])
  expect(h.core.store.need("issue", issue)).toMatchObject({ state, assignee: { agent: h.id } })
  expect(h.core.store.need("agent", h.id).instructions).toBe("Watch prices.")
  expect(words.get(place)).toEqual(draft)
  expect(h.error).not.toHaveBeenCalled()
})

it.each(["before", "after", "refused before", "refused after"])("only assigns a card shown in Done when the move settles %s the assignment", async (order) => {
  const h = await sharedBot()
  const issue = h.elsewhere({ op: "issue.create", issue: { title: "Check prices" } }).made!
  await settle()
  const words = new Words(), place = "bot:" + h.id + ":instructions"
  const store = new WorkStore(h.source, h.error, undefined, () => words)
  const draft = { text: "Ask first.", was: h.bot().instructions }
  sendDraft(words, place, draft, Promise.resolve(false))
  await words.get<Draft>(place)!.sending
  h.hold()
  const moving = store.run({ type: "issue.update", issue, patch: { state: "done" } })
  const [deliver] = h.take()
  const move = h.mac.sent.at(-1)!
  h.release()
  expect(store.read().issues.find(i => i.id === issue)?.state).toBe("done")
  expect(h.source.read().issues.find(i => i.id === issue)?.state).toBe("todo")
  const first = order.endsWith("before"), refused = order.startsWith("refused")
  let finish!: (ok: boolean) => void
  if (first) sendDraft(words, "issue:" + issue + ":title", { text: "Check prices", was: "Check prices" }, new Promise<boolean>(resolve => { finish = resolve }))
  const assigned = store.run({ type: "issue.update", issue, patch: { assignee: h.id } })
  if (!first) expect(await assigned).toBeDefined()
  if (refused) h.push({ type: "error", id: move.id, code: "refused", error: "Move refused." })
  else deliver()
  expect(Boolean(await moving)).toBe(!refused)
  if (first) finish(true)
  expect(await assigned).toBeDefined()
  expect(h.mac.sent.flatMap(m => m.type === "core.change" ? [m.command] : [])).toEqual([
    { op: "issue.update", issue, set: { state: "done" } },
    { op: "issue.update", issue, set: { assignee: { agent: h.id } } },
  ])
  expect(h.core.store.need("issue", issue)).toMatchObject({ state: refused ? "todo" : "done", assignee: { agent: h.id } })
  expect(h.core.store.need("agent", h.id).instructions).toBe("Watch prices.")
  expect(words.get(place)).toEqual(draft)
  expect(h.error).toHaveBeenCalledTimes(Number(refused))
})

it.each(["after dispatch", "during a title save"])("refuses Start when the blocker’s move to Done is confirmed %s", async (order) => {
  const h = await sharedBot()
  const project = h.elsewhere({ op: "project.create", project: { name: "Prices", prefix: "PRC", repos: [] } }).made!
  const blocker = h.elsewhere({ op: "issue.create", issue: { project, title: "Pick a route" } }).made!
  const issue = h.elsewhere({ op: "issue.create", issue: { project, title: "Check prices", blocked_by: [blocker] } }).made!
  await settle()
  const words = new Words(), place = "bot:" + h.id + ":instructions"
  const store = new WorkStore(h.source, h.error, undefined, () => words)
  const draft = { text: "Ask first.", was: h.bot().instructions }
  sendDraft(words, place, draft, Promise.resolve(false))
  await words.get<Draft>(place)!.sending
  h.hold()
  const moving = store.run({ type: "issue.update", issue: blocker, patch: { state: "done" } })
  const [confirm] = h.take()
  expect(store.read().issues.find(i => i.id === blocker)?.state).toBe("done")
  expect(h.source.read().issues.find(i => i.id === blocker)?.state).toBe("todo")
  const delayed = order === "during a title save"
  if (delayed) words.set("issue:" + issue + ":title", { text: "Check fares", was: "Check prices" })
  else h.release()
  const press = { type: "issue.update", issue, patch: { assignee: h.id, state: "doing" } } as const
  const sent = store.run(press)
  if (delayed) {
    await settle()
    expect(h.mac.sent.at(-1)).toMatchObject({ type: "core.get", query: { op: "read", kind: "issue", id: issue } })
  } else expect(await sent).toBeUndefined()
  confirm()
  expect(await moving).toBeDefined()
  if (delayed) h.release()
  expect(await sent).toBeUndefined()
  expect(store.failure(press)).toBe("unsent")
  expect(h.error).toHaveBeenCalledWith("This issue wasn’t ready to start. Check its status and try again.")
  expect(h.core.store.need("issue", issue)).toMatchObject({ state: "todo", title: delayed ? "Check fares" : "Check prices" })
  expect(h.core.store.need("issue", issue).assignee).toBeUndefined()
  expect(h.core.store.all("run", { issue })).toHaveLength(0)
  expect(h.core.store.need("agent", h.id).instructions).toBe("Watch prices.")
  expect(words.get(place)).toEqual(draft)
  const changes = () => h.mac.sent.flatMap(m => m.type === "core.change" ? [m.command.op] : [])
  expect(changes()).toEqual(delayed ? ["issue.update", "issue.update"] : ["issue.update"])
  expect((await store.run({ ...press }))?.id).toBeTruthy()
  expect(changes().slice(-2)).toEqual(["agent.update", "thread.create"])
  expect(h.core.store.need("agent", h.id).instructions).toBe("Ask first.")
  expect(h.core.store.all("run", { issue })).toHaveLength(1)
})

it.each(["done", "todo"])("saves the chosen bot’s instructions when starting a %s issue", async (state) => {
  const h = await sharedBot()
  const issue = h.elsewhere({ op: "issue.create", issue: { title: "Check prices", state } }).made!
  await settle()
  const words = new Words(), place = "bot:" + h.id + ":instructions"
  const store = new WorkStore(h.source, h.error, undefined, () => words)
  words.set(place, { text: "Ask first.", was: h.bot().instructions })
  const patch = { assignee: h.id, ...(state === "done" && { state: "doing" as const }) }
  const sent = await store.run({ type: "issue.update", issue, patch })
  expect(sent?.id).toBeTruthy()
  expect(h.mac.sent.flatMap(m => m.type === "core.change" ? [m.command.op] : [])).toEqual(["agent.update", "thread.create", ...(state === "done" ? ["issue.update"] : [])])
  expect(h.core.store.need("agent", h.id).instructions).toBe("Ask first.")
  expect(h.core.store.all("run", { issue })).toHaveLength(1)
  expect(words.get(place)).toBeUndefined()
  expect(h.error).not.toHaveBeenCalled()
})

it.each(["Start", "Give it to"])("saves a restored draft equal to just the preview before %s", async (press) => {
  const h = await sharedBot()
  const preview = "x".repeat(199) + "…", body = preview + "\nAlso do this."
  const issue = h.elsewhere({ op: "issue.create", issue: { title: "Check prices", body } }).made!
  await settle()
  const words = new Words()
  const store = new WorkStore(h.source, h.error, undefined, () => words)
  expect(store.read().issues.find(i => i.id === issue)).toMatchObject({ body: preview, partial: true })
  words.set("issue:" + issue + ":body", { text: preview, was: body })
  h.hold()
  const saving = store.run({ type: "agent.update", agent: h.id, patch: { instructions: "Ask first." } })
  const patch = press === "Start" ? { assignee: h.id, state: "doing" as const } : { assignee: h.id }
  const sent = store.run({ type: "issue.update", issue, patch })
  await settle()
  expect(h.core.store.all("run", { issue })).toHaveLength(0)
  h.release()
  expect(await saving).toBeDefined()
  expect((await sent)?.id).toBeTruthy()
  expect(h.mac.sent.flatMap(m => m.type === "core.change" ? [m.command.op] : [])).toEqual(["agent.update", "issue.update", "thread.create"])
  expect(h.core.store.body(issue)).toBe(preview)
  expect(h.core.store.need("agent", h.id).instructions).toBe("Ask first.")
  expect(h.core.store.all("run", { issue })).toHaveLength(1)
  expect(h.error).not.toHaveBeenCalled()
})

it.each(["title", "description", "assignee", "instructions", "priority", "lost answer"])("checks the issue and bot only on first arrival after a drop: %s", async (change) => {
  vi.useFakeTimers({ toFake: ["Date"] })
  const h = await sharedBot()
  const prefix = "x".repeat(200)
  const issue = h.elsewhere({ op: "issue.create", issue: { title: "Check prices", body: prefix + " first" } }).made!
  await settle()
  const before = h.core.store.need("issue", issue)
  const accepted = change === "lost answer"
  if (accepted) h.mac.deaf = true
  else h.hold()
  const sent = h.store.run({ type: "issue.update", issue, patch: { assignee: h.id, ...(change !== "assignee" && { state: "doing" as const }) } })
  await settle()
  if (!accepted) {
    h.take()
    h.release()
  }
  h.drop()
  expect(h.core.store.all("run", { issue })).toHaveLength(Number(accepted))
  if (change === "instructions") h.elsewhere({ op: "agent.update", agent: h.id, set: { instructions: "Do something else." } })
  else {
    const set = change === "priority" ? { priority: "high" } : change === "assignee" ? { assignee: "me" } : change === "description" ? { body: prefix + " second" } : { title: "Other task" }
    h.elsewhere({ op: "issue.update", issue, set })
  }
  if (change === "description") {
    const after = h.core.store.need("issue", issue)
    expect(after).toMatchObject({ excerpt: before.excerpt, body_at: before.body_at })
    expect(after.body_revision).toBeGreaterThan(before.body_revision!)
  }
  await h.connect()
  const result = await sent
  const starts = h.mac.sent.filter(m => m.type === "core.change" && m.command.op === "thread.create")
  expect(starts).toHaveLength(2)
  expect(starts[1]).toEqual(starts[0])
  if (accepted || change === "priority") {
    expect(h.core.store.all("run", { issue })).toHaveLength(1)
    expect(result?.id).toBe(h.core.store.all("run", { issue })[0].thread)
    expect(h.error).not.toHaveBeenCalled()
  } else {
    expect(result).toBeUndefined()
    expect(h.error).toHaveBeenCalledWith(expect.stringContaining("changed"))
    expect(h.core.store.all("thread")).toEqual([])
    expect(h.core.store.all("run", { issue })).toEqual([])
    expect(h.core.store.need("issue", issue).assignee).toBe(change === "assignee" ? "me" : undefined)
  }
})

it("starts an issue once, however often and wherever Start is pressed", async () => {
  const h = await open()
  await h.connect()
  const issue = (await h.store.run({ type: "issue.create", title: "Check docs" }))!.id!
  const second = new CoreSource((h.client as unknown as { bridge: ConstructorParameters<typeof CoreSource>[0] }).bridge, h.client)
  stops.push(second.start())
  await settle()
  await h.start("Something else")
  const press = { type: "issue.update", issue, patch: { assignee: "remy", state: "doing" } } as const
  const [one, two, three] = await Promise.all([h.store.run(press), h.store.run(press), second.run(press)])
  expect(h.core.store.all("run", { issue })).toHaveLength(1)
  expect([two, three]).toEqual([one, one])
  expect(h.error).not.toHaveBeenCalled()
})

it("changes who may use an account without undoing a change made a moment before", async () => {
  const h = await open()
  await h.connect()
  h.push({ type: "apps", apps: [{ slug: "gmail", name: "Gmail", status: "connected", accounts: [{ key: "home", account: "me@x.com", status: "connected" }, { key: "work", account: "work@x.com", status: "connected" }] }, { slug: "slack", name: "Slack", status: "connected" }] })
  const bot = h.elsewhere({ op: "agent.create", agent: { name: "Juno", instructions: "Read mail", tools: ["mail", "memory", "web"], connections: [{ app: "gmail", key: "home", access: "write" }] } }).made!
  await vi.waitFor(() => expect(h.read().agents.some((a) => a.id === bot)).toBe(true))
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

it("shows and changes what holds a bot back, and asks for a run as a run", async () => {
  const h = await open()
  await h.connect()
  const bot = h.elsewhere({ op: "agent.create", agent: { name: "Morning", instructions: "Say what is on", tools: ["tasks", "calendar"], read_only: true, glance: true, ask_always: true } }).made!
  await settle()
  const shown = () => h.read().agents.find((a) => a.id === bot)
  expect(shown()).toMatchObject({ asks: "always", read_only: true, sees: "titles" })
  const thread = await h.start("What is on today?", { agent: bot })
  const run = h.runOf(thread)
  h.core.change((work) => work.ask({ id: run.id + ":start", kind: "approval", title: "Run Morning now?", yes: "Run", run: run.id }))
  await vi.waitFor(() => expect(h.read().requests).toMatchObject([{ title: "Run Morning now?", yes: "Run", kind: "access" }]))
  await h.store.run({ type: "agent.update", agent: bot, patch: { asks: "scheduled", read_only: false } })
  expect(shown()).toMatchObject({ asks: "scheduled", read_only: undefined, sees: "titles" })
  await h.store.run({ type: "agent.update", agent: bot, patch: { asks: undefined, sees: "all" } })
  const { ask_always, ask_first, read_only, glance } = h.core.store.need("agent", bot)
  expect([ask_always, ask_first, read_only, glance]).toEqual([undefined, undefined, undefined, undefined])
  expect(shown()).toMatchObject({ asks: undefined, sees: "all" })
})

it("asks him again when someone else changed the same account first", async () => {
  const h = await open()
  await h.connect()
  h.push({ type: "apps", apps: [{ slug: "gmail", name: "Gmail", status: "connected" }] })
  const agent = h.elsewhere({ op: "agent.create", agent: { name: "Juno", instructions: "Read", tools: ["mail", "memory", "web"], connections: [{ app: "gmail", access: "read" }] } }).made!
  await settle()
  h.hold()
  const late = h.store.run({ type: "connection.allow", connection: "gmail", agent, access: "act" })
  h.elsewhere({ op: "agent.update", agent, set: { connections: [] } })
  h.release()
  expect(await late).toBeUndefined()
  expect(h.error).toHaveBeenCalledWith("That changed since you opened it. Check it and try again.")
  expect(h.core.store.need("agent", agent).connections).toEqual([])
  expect(h.read().connections[0].allowed[agent]).toBeUndefined()
})

it("adds and removes a project's repositories, keeping the rest and what another device changed", async () => {
  const h = await open()
  await h.connect()
  const first = { repo: "him/app", default_branch: "trunk", setup: "pnpm i", checks: [{ name: "Tests", command: "pnpm test" }] }
  const project = h.core.change((work) => work.createProject({ name: "App", repos: [first] })).value.id
  const repos = () => h.core.store.need("project", project).repos
  const shown = () => h.read().projects.find((p) => p.id === project)
  await vi.waitFor(() => expect(shown()).toMatchObject({ repo: "him/app", repos: [{ repo: "him/app" }] }))
  await h.store.run({ type: "project.repo", project, repo: "him/site" })
  expect(repos()).toMatchObject([first, { repo: "him/site" }])
  expect(shown()!.repos).toEqual([{ repo: "him/app", branch: "trunk" }, { repo: "him/site" }])

  h.hold()
  const late = h.store.run({ type: "project.repo", project, repo: "him/docs" })
  h.elsewhere({ op: "project.update", project, set: { repos: [{ ...first, setup: "npm i" }, { repo: "him/phone" }] } })
  h.release()
  expect(await late).toEqual({})
  expect(repos()).toMatchObject([{ ...first, setup: "npm i" }, { repo: "him/phone" }, { repo: "him/docs" }])

  await h.store.run({ type: "project.repo", project, repo: "Him/Phone", remove: true })
  expect(repos()).toMatchObject([{ ...first, setup: "npm i" }, { repo: "him/docs" }])
  expect(repos()).toHaveLength(2)
  expect(h.error).not.toHaveBeenCalled()
})

it("makes one edit to a project's repositories after the other, so a quick change of mind holds", async () => {
  const h = await open()
  await h.connect()
  const project = h.core.change((work) => work.createProject({ name: "App", repos: [{ repo: "him/app" }, { repo: "him/site" }] })).value.id
  const names = () => h.core.store.need("project", project).repos.map((r) => r.repo)
  const edit = (repo: string, remove?: boolean) => h.store.run({ type: "project.repo", project, repo, remove })
  await vi.waitFor(() => expect(h.read().projects.find((p) => p.id === project)?.repos).toHaveLength(2))

  h.hold()
  const added = [edit("him/docs"), edit("him/docs", true)]
  h.release()
  expect(await Promise.all(added)).toEqual([{}, {}])
  expect(names()).toEqual(["him/app", "him/site"])

  h.hold()
  const removed = [edit("him/site", true), edit("him/site")]
  h.release()
  expect(await Promise.all(removed)).toEqual([{}, {}])
  expect(names()).toEqual(["him/app", "him/site"])
  expect(h.error).not.toHaveBeenCalled()
})

/** A project, one with no repository, an issue in it, and a computer. */
async function coding() {
  const h = await open()
  await h.connect()
  h.core.change(() => { h.core.store.add("runner", { id: "dev_pc", name: "Mac", kind: "mac", folders: [{ folder: "bare", name: "Bare" }], codex: "managed", engines: ["codex"], parallel: 4, online: true }) })
  const project = h.core.change((work) => work.createProject({ name: "App", repos: [{ repo: "him/old" }] })).value.id
  const bare = h.core.change((work) => work.createProject({ name: "Bare", folders: [{ runner: "dev_pc", folder: "bare", name: "Bare" }] })).value.id
  const issue = (await h.store.run({ type: "issue.create", title: "Fix reconnect", patch: { project: bare } }))!.id!
  await vi.waitFor(() => { expect(h.read().coders).toHaveLength(1); expect(h.read().projects.map((p) => p.id)).toEqual(expect.arrayContaining([project, bare])) })
  const edit = (repo: string, remove?: boolean, at = project) => h.store.run({ type: "project.repo", project: at, repo, remove })
  const send = (repo: string) => h.store.run({ type: "thread.start", text: "Fix it", agent: "remy", project, runner: "dev_pc", repo })
  const repos = () => h.core.store.need("project", project).repos
  const said = () => h.error.mock.calls.map(([why]) => why)
  return { ...h, project, bare, issue, edit, send, repos, said }
}
const SAVING = "The project’s repositories are still being saved. Try again in a moment."

it("starts no work while his edits to the project's repositories are on their way, not even later", async () => {
  const h = await coding()
  h.hold()
  const edits = [h.edit("him/new")]
  expect(await h.send("him/old")).toBeUndefined()
  edits.push(h.edit("him/old", true), h.edit("him/bare", undefined, h.bare))
  await h.store.run({ type: "issue.update", issue: h.issue, patch: { assignee: "remy", state: "doing" } })
  const mine = h.store.run({ type: "issue.update", issue: h.issue, patch: { assignee: "me" } })
  const stopped = h.store.run({ type: "stop" })
  h.release()
  await Promise.all([...edits, mine, stopped])
  expect(h.said()).toEqual([SAVING, SAVING])
  expect(h.core.store.all("run")).toEqual([])
  expect(h.core.store.need("issue", h.issue).assignee).toBe("me")

  expect(h.runOf((await h.send("him/new"))!.id!).repo).toBe("him/new")
  const given = await h.store.run({ type: "issue.update", issue: h.issue, patch: { assignee: "remy", state: "doing" } })
  expect(h.runOf(given!.id!)).toMatchObject({ runner: "dev_pc", repo: "him/bare" })
})

it("tells a start held back here from one the Brain turned down", async () => {
  const h = await coding()
  h.hold()
  const added = h.edit("him/new")
  const start = { type: "thread.start", text: "Fix it", agent: "remy", project: h.project, runner: "dev_pc", repo: "him/old" } as const
  await h.store.run(start)
  expect(h.store.failure(start)).toBe("unsent")
  h.release()
  await added
  const other = { ...start, repo: "him/new" }
  await h.store.run(other)
  expect(h.store.failure(other)).toBe("refused")
})

it("sends the pressed Mac folder across CorePress before another copy replaces it", async () => {
  const h = await coding()
  const runner = "dev_pc", project = h.bare
  const folders = ["bare", "second"].map((folder) => ({ runner, folder, name: "Bare" }))
  h.core.change(() => { h.core.store.set("runner", h.core.store.need("runner", runner), { folders }) })
  const start = { type: "thread.start", project, runner, text: "Check the build", agent: "remy", key: crypto.randomUUID() } as const
  rememberFolder(start, h.read().projects.find((p) => p.id === project), { id: runner, name: "Mac", online: true, kind: "mac", offered: folders })
  const arrived = vi.fn()
  h.before((message) => {
    if (message.type !== "core.change" || message.command.op !== "thread.create") return
    arrived(message.command.expect_folder)
    h.elsewhere({ op: "project.update", project, set: { folders: [folders[1]] } })
  })
  expect(await h.store.run(start)).toBeUndefined()
  expect(arrived.mock.calls).toEqual([["bare"]])
  expect(h.store.failure(start)).toBe("refused")
  expect(h.core.store.all("thread")).toEqual([])
})

it("starts no work in another repository than the one he saw", async () => {
  const h = await coding()
  h.hold()
  const sent = h.send("him/old")
  h.elsewhere({ op: "project.update", project: h.project, set: { repos: [{ repo: "him/theirs" }, { repo: "him/old" }] } })
  h.release()
  expect(await sent).toBeUndefined()
  expect(h.said()).toEqual(["App no longer starts in him/old. Check its repositories and try again."])
  expect(h.core.store.all("thread")).toEqual([])
})

it("removes a repository only as he saw it, however long the removal waits", async () => {
  const h = await coding()
  h.hold()
  const added = h.edit("him/new"), removed = h.edit("him/old", true)
  h.elsewhere({ op: "project.update", project: h.project, set: { repos: [{ repo: "him/old", setup: "npm i" }] } })
  h.release()
  await added
  expect(await removed).toBeUndefined()
  expect(h.said()).toEqual(["That changed since you opened it. Check it and try again."])
  expect(h.repos()).toMatchObject([{ repo: "him/old", setup: "npm i" }, { repo: "him/new" }])
  await h.edit("him/old", true)
  expect(h.repos().map(({ repo }) => repo)).toEqual(["him/new"])
})

it("shows the branch of the repository that comes first while the old one is being removed", async () => {
  const h = await open()
  await h.connect()
  const project = h.core.change((work) => work.createProject({ name: "App", repos: [{ repo: "him/app", default_branch: "trunk" }, { repo: "him/site" }] as { repo: string }[] })).value.id
  const shown = () => h.read().projects.find((p) => p.id === project)
  await vi.waitFor(() => expect(shown()).toMatchObject({ repo: "him/app", branch: "trunk" }))
  h.hold()
  const removed = h.store.run({ type: "project.repo", project, repo: "him/app", remove: true })
  expect(shown()).toMatchObject({ repo: "him/site", branch: "main" })
  h.release()
  await removed
  expect(shown()).toMatchObject({ repo: "him/site", branch: "main" })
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

it("gives up a Stop the brain didn't get before the link went, and never sends it later", async () => {
  const h = await open()
  await h.connect()
  const id = await h.start("Long job")
  h.core.change((work) => work.moveRun(h.runOf(id).id, "running"))
  h.hold()
  const stopping = h.store.run({ type: "stop", thread: id })
  h.take()
  h.drop()
  expect(await stopping).toEqual({ unreached: true })
  expect(await h.store.run({ type: "stop", thread: id })).toEqual({ unreached: true })
  h.release()
  const before = h.mac.sent.length
  await h.connect()
  await vi.waitFor(() => expect(h.read().offline).toBe(false))
  await settle()
  expect(h.mac.sent.slice(before).filter((m) => m.type === "core.change")).toEqual([])
  expect(h.runOf(id).stopping).toBeFalsy()
  expect(h.error).not.toHaveBeenCalled()
})

/** Work on his Mac: a conversation whose run that computer was sent and has begun. */
const onMac = async (h: Awaited<ReturnType<typeof open>>, text: string) => {
  const id = await h.start(text)
  h.core.change(() => {
    if (!h.core.store.all("runner").some((r) => r.id === "dev_mac")) h.core.store.add("runner", { id: "dev_mac", name: "MacBook", kind: "mac", engines: ["codex"], parallel: 3, online: true })
    h.core.store.set("run", h.runOf(id), { sent: true, runner: "dev_mac" })
  })
  h.core.change((work) => work.moveRun(h.runOf(id).id, "running"))
  await settle()
  return id
}
const shows = (h: Awaited<ReturnType<typeof open>>, id: string) => h.read().threads.find((t) => t.id === id)

it("ends the conversation with a line that says it stopped, as the servers would, and only once", async () => {
  const h = await open()
  await h.connect()
  const id = await onMac(h, "Long job"), next = await onMac(h, "Other job")
  for (const one of [id, next]) h.source.open(one)
  await settle()
  h.core.change(() => { const { id: _, revision: _r, created_at: _c, updated_at: _u, started_at: _s, sent: _t, ...rest } = h.runOf(next); h.core.store.add("run", { ...rest, id: "run_next", state: "queued" }) })
  await settle()
  const lines = (one: string) => h.source.entries(one)?.flatMap((e) => (e.kind === "notice" ? [e.text] : []))
  h.drop()
  expect(lines(id)).toEqual([])
  h.source.stopping()([id, next])
  expect([lines(id), lines(next)]).toEqual([["Stopped"], []])
  h.core.change((work) => work.moveRun(h.runOf(id).id, "stopped"))
  await h.connect()
  await settle()
  expect(lines(id)).toEqual(["Stopped"])
})

it("believes this Mac over what the servers sent between his Stop and its answer", async () => {
  const h = await open()
  await h.connect()
  const id = await onMac(h, "Long job"), confirm = h.source.stopping()
  h.source.open(id)
  h.core.change(() => h.core.store.set("run", h.runOf(id), { stopping: true }))
  await settle()
  expect(shows(h, id)?.stopping).toBe(true)
  h.drop()
  confirm([id])
  expect(shows(h, id)).toMatchObject({ state: "stopped", stopping: undefined })
})

it("puts the line that says it stopped after everything else in the conversation", async () => {
  const h = await open()
  await h.connect()
  const id = await onMac(h, "Long job")
  h.source.open(id)
  await settle()
  const entry = { id: "late", at: Date.now() + 60_000, kind: "notice" as const, text: "Moved" }
  vi.spyOn(from, "entries").mockReturnValueOnce([entry])
  h.source.stopping()([id])
  expect(h.source.entries(id)).toMatchObject([{ text: "Moved" }, { text: "Stopped", at: entry.at }])
})

it("shows only the run this Mac stopped as stopped, until the servers say more about it", async () => {
  const h = await open()
  await h.connect()
  const id = await onMac(h, "Long job"), other = await onMac(h, "Other job"), run = h.runOf(id)
  h.drop()
  const kept = vi.spyOn(localStorage, "setItem")
  h.source.stopping()([id])
  expect(shows(h, id)).toMatchObject({ state: "stopped", step: undefined, started_at: undefined })
  expect(shows(h, id)?.run).toBeUndefined()
  expect(shows(h, other)).toMatchObject({ state: "running", run: h.runOf(other).id })
  expect(kept).not.toHaveBeenCalled()

  // Losing touch with this Mac tells them nothing about the run.
  h.core.change(() => h.core.store.set("run", run, { lost: true }))
  await h.connect()
  expect(h.read().offline).toBe(false)
  expect(shows(h, id)).toMatchObject({ state: "stopped", step: undefined })
  h.core.change(() => h.core.store.set("run", h.runOf(id), { lost: undefined }))
  await settle()
  expect(shows(h, id)).toMatchObject({ state: "running", run: run.id })
  h.core.change(() => h.core.store.set("run", h.runOf(id), { lost: true }))
  await settle()
  expect(shows(h, id)?.state, "their newer word was forgotten").toBe("running")
  h.core.change((work) => work.moveRun(run.id, "done"))
  await settle()
  expect(shows(h, id)?.state).toBe("done")
})

it("never shows a newer run of the same conversation as stopped", async () => {
  const h = await open()
  await h.connect()
  const id = await onMac(h, "Long job"), first = h.runOf(id)
  h.drop()
  const confirm = h.source.stopping()
  h.core.change((work) => work.moveRun(first.id, "stopped"))
  h.elsewhere({ op: "thread.send", thread: id, text: "Go on" })
  const second = h.core.store.all("run", { thread: id }).find((r) => r.id !== first.id)!
  h.core.change(() => h.core.store.set("run", second, { sent: true, runner: "dev_mac" }))
  h.core.change((work) => work.moveRun(second.id, "running"))
  await h.connect()
  confirm([id])
  expect(shows(h, id)).toMatchObject({ state: "running", run: second.id })
})

it("goes by the work that still waits behind the run this Mac stopped", async () => {
  const h = await open()
  await h.connect()
  const id = await onMac(h, "Long job"), first = h.runOf(id)
  h.core.change(() => { const { id: _, revision: _r, created_at: _c, updated_at: _u, started_at: _s, sent: _t, ...rest } = first; h.core.store.add("run", { ...rest, id: "run_next", state: "queued" }) })
  await settle()
  h.drop()
  h.source.stopping()([id])
  expect(shows(h, id)?.state).toBe("queued")
})

it("shows what the servers last said again once this Mac works on that conversation again", async () => {
  const h = await open()
  await h.connect()
  const id = await onMac(h, "Long job"), other = await onMac(h, "Other job")
  h.drop()
  h.source.stopping()([id, other])
  h.source.resumed([id])
  expect([id, other].map((one) => shows(h, one)?.state)).toEqual(["running", "stopped"])
})

it("asks him nothing for a run this Mac stopped, and its piece of a plan is stopped too", async () => {
  const h = await open()
  await h.connect([CORE, "plan.start"])
  const id = await onMac(h, "Long job"), project = h.core.change((work) => work.createProject({ name: "Remy" })).value.id
  h.core.change((work) => {
    work.ask({ kind: "question", title: "Which one?", run: h.runOf(id).id, thread: id, questions: [{ id: "q", text: "Which one?", options: [] }] } as never)
    h.core.store.add("plan", { id: "pln_a", title: "Launch", goal: "Launch", project, state: "started", pieces: [{ id: "p", title: "Long job", text: "Long job", agent: "remy", runner: "dev_mac", after: [], state: "going", thread: id }] })
  })
  await settle()
  const seen = () => [h.read().requests.length, h.read().plans?.[0].pieces[0].state]
  expect(seen()).toEqual([1, "going"])
  h.drop()
  h.source.stopping()([id])
  expect(seen()).toEqual([0, "stopped"])
})

it("makes a new row and a new talk only of the conversation this Mac stopped, and again once the servers say more", async () => {
  const h = await open()
  await h.connect()
  const id = await onMac(h, "Long job"), other = await onMac(h, "Other job"), run = h.runOf(id)
  for (const one of [id, other]) h.source.open(one)
  await settle()
  const seen = () => ({ row: shows(h, id)!, beside: shows(h, other)!, talk: h.source.entries(id)!, talkBeside: h.source.entries(other)! })
  const lines = () => seen().talk.flatMap((e) => (e.kind === "notice" ? [e.text] : []))
  h.drop()
  const before = seen()
  h.source.stopping()([id])
  const stopped = seen()
  expect(stopped.row).not.toBe(before.row)
  expect(stopped.talk).not.toBe(before.talk)
  expect([stopped.row.state, lines()]).toEqual(["stopped", ["Stopped"]])
  expect(stopped.beside).toBe(before.beside)
  expect(stopped.talkBeside).toBe(before.talkBeside)

  await h.connect()
  await settle()
  expect(seen().row, "nothing new was said, so nothing redraws").toBe(stopped.row)
  h.core.change(() => h.core.store.set("run", h.runOf(id), { reason: "Still going" }))
  await settle()
  const after = seen()
  expect(after.row).not.toBe(stopped.row)
  expect(after.talk).not.toBe(stopped.talk)
  expect([after.row.state, after.row.run, lines()]).toEqual(["running", run.id, []])
  expect(after.beside).toBe(before.beside)
})

it("counts a run this Mac stopped as neither at work nor lost, also when the servers lose touch with this Mac", async () => {
  const h = await open()
  await h.connect()
  const id = await onMac(h, "Long job"), other = await onMac(h, "Other job")
  const counts = (one: string) => [atWork(h.read(), shows(h, one)!), shows(h, one)?.lost, shows(h, one)?.step]
  expect(counts(id)).toEqual([true, undefined, undefined])
  h.drop()
  h.source.stopping()([id])
  expect(counts(id)).toEqual([false, undefined, undefined])
  h.core.change(() => { for (const one of [id, other]) h.core.store.set("run", h.runOf(one), { lost: true }) })
  await h.connect()
  await settle()
  expect(counts(other)).toEqual([false, true, "MacBook is offline"])
  expect(counts(id)).toEqual([false, undefined, undefined])
  expect(shows(h, id)?.state).toBe("stopped")

  const again = await onMac(h, "Third job")
  h.core.change(() => h.core.store.set("run", h.runOf(again), { lost: true }))
  await settle()
  expect(counts(again)).toEqual([false, true, "MacBook is offline"])
  h.source.stopping()([again])
  expect(counts(again)).toEqual([false, undefined, undefined])
})

it("doesn't say a run this Mac stopped waits for his yes, only one behind it that does", async () => {
  const h = await open()
  await h.connect()
  const id = await h.start("Long job"), run = h.runOf(id)
  h.core.change((work) => { work.askToStart(run); h.core.store.set("run", h.core.store.need("run", run.id), { sent: true }) })
  await vi.waitFor(() => expect(shows(h, id)?.state).toBe("needs_you"))
  const asks = () => [shows(h, id)?.state, h.read().requests.length]
  h.drop()
  h.source.stopping()([id])
  expect(asks()).toEqual(["stopped", 0])
  await h.connect()
  await settle()
  expect(asks()).toEqual(["stopped", 0])

  const { id: _, revision: _r, created_at: _c, updated_at: _u, started_at: _s, sent: _t, ...rest } = run
  h.core.change(() => h.core.store.add("run", { ...rest, id: "run_next", state: "queued" }))
  await settle()
  expect(asks()).toEqual(["queued", 0])
  h.core.change((work) => work.askToStart(h.core.store.need("run", "run_next")))
  await settle()
  expect(asks()).toEqual(["needs_you", 1])
})

it("says within seconds that a Stop got no answer", async () => {
  const h = await open()
  await h.connect()
  const id = await h.start("Long job")
  vi.useFakeTimers()
  h.mac.deaf = true
  const stopping = h.store.run({ type: "stop", thread: id })
  await vi.advanceTimersByTimeAsync(5_000)
  expect(await stopping).toEqual({ unreached: true })
})

it("doesn't call work stopped that it hasn't heard of yet, or that belongs to the home he left", async () => {
  const h = await open()
  await h.connect()
  await h.start("Something else")
  const id = h.elsewhere({ op: "thread.create", text: "Started on the phone" }).made!
  h.core.change((work) => work.moveRun(h.runOf(id).id, "running"))
  h.elsewhere({ op: "run.stop", thread: id })
  const heard = h.store.run({ type: "stop" })
  await settle()
  h.core.change((work) => work.moveRun(h.runOf(id).id, "stopped"))
  expect(await heard).toEqual({ unconfirmed: [] })

  const left = await h.start("Still going")
  h.core.change((work) => work.moveRun(h.runOf(left).id, "running"))
  await settle()
  vi.useFakeTimers()
  const stopping = h.store.run({ type: "stop" })
  await vi.advanceTimersByTimeAsync(100)
  h.drop()
  h.push({ type: "snapshot.clear" })
  await vi.advanceTimersByTimeAsync(5_000)
  vi.useRealTimers()
  expect((await stopping)!.unconfirmed).toHaveLength(1)
})

it("keeps a message that lands while its conversation is being read", async () => {
  const h = await open()
  await h.connect()
  const id = await h.start("Question")
  await settle()
  h.before((message) => { if (message.type === "core.get" && message.query.op === "list" && message.query.kind === "request") queueMicrotask(() => h.core.change((work) => work.say(id, "Final answer", "agent", h.runOf(id)))) })
  h.source.open(id)
  await vi.waitFor(() => expect(said(h.source.entries(id))).toEqual(["Question", "Final answer"]))
})

it("sends a press again as the same press", async () => {
  const h = await open()
  await h.connect()
  vi.useFakeTimers()
  h.mac.deaf = true
  const press = () => h.store.run({ type: "thread.start", agent: "remy", text: "Book a table", key: "one-press" })
  const first = press()
  await vi.advanceTimersByTimeAsync(20_000)
  expect(await first).toBeUndefined()
  h.mac.deaf = false
  expect((await press())?.id).toBe(h.core.store.all("thread")[0].id)
  expect(h.core.store.all("run")).toHaveLength(1)
  vi.useRealTimers()
})

it("tells several tasks one thing as one press, and shows what became of it at each", async () => {
  const h = await open()
  await h.connect([CORE])
  expect(h.read().tells).toBe(false)
  await h.connect([CORE, "run.tell"])
  expect(h.read().tells).toBe(true)
  const project = h.core.change((work) => work.createProject({ name: "Northstar" })).value.id
  const ids = [await h.start("Write the plan", { project }), await h.start("Check the plan", { project }), await h.start("Something else", { project })]
  h.core.change((work) => ids.forEach((id) => work.dispatch(h.runOf(id))))
  await vi.waitFor(() => expect(h.read().threads.filter((t) => t.run)).toHaveLength(3))
  const runs = ids.slice(0, 2).map((id) => h.read().threads.find((t) => t.id === id)!.run!)
  expect(runs).toEqual(ids.slice(0, 2).map((id) => h.runOf(id).id))
  h.core.change((work) => { work.moveRun(runs[1], "running"); work.moveRun(runs[1], "done") })
  const tell = () => h.store.run({ type: "tell", project, runs, text: "Use the new names", key: "one-press" })
  const { id } = (await tell())!
  expect((await tell())!.id).toBe(id)
  await vi.waitFor(() => expect(h.read().told?.[0].targets[0].state).toBe("waiting"))
  h.core.change((work) => work.told(h.runOf(ids[0]), id!))
  await vi.waitFor(() => expect(h.read().told).toMatchObject([{ id, text: "Use the new names", targets: [{ run: runs[0], thread: ids[0], title: "Write the plan", state: "taken" }, { run: runs[1], state: "missed", reason: "It had already finished." }] }]))
  expect(h.core.store.all("run")).toHaveLength(3)
})

it("keeps a message to several tasks as the same press while an older brain that can't do it is there", async () => {
  const h = await open()
  await h.connect([CORE, "run.tell"])
  const project = h.core.change((work) => work.createProject({ name: "Northstar" })).value.id
  const id = await h.start("Write the plan", { project })
  h.core.change((work) => work.dispatch(h.runOf(id)))
  const command = { type: "tell" as const, project, runs: [h.runOf(id).id], text: "Use the new names", key: "one-press" }
  h.mac.deaf = true
  const first = h.store.run(command)
  await settle()
  h.drop()
  h.mac.sent.length = 0
  await h.connect([CORE])
  expect(await first).toBeUndefined()
  expect(h.store.failure(command)).toBeUndefined()
  expect(await h.store.run(command)).toBeUndefined()
  expect(h.store.failure(command)).toBe("unsent")
  expect(h.mac.sent.filter((message) => message.type === "core.change")).toEqual([])
  h.drop()
  await h.connect([CORE, "run.tell"])
  expect((await h.store.run(command))!.id).toBe(h.core.store.all("instruction")[0].id)
  expect(h.core.store.all("instruction")).toHaveLength(1)
})

/** A project with a plan he can start: two pieces at once on a computer, and one after them. */
async function planned() {
  const h = await open()
  h.core.change(() => h.core.store.add("runner", { id: "dev_mac", name: "MacBook", kind: "mac", engines: ["codex"], parallel: 2, online: true }))
  await h.connect([CORE, "plan.start"])
  const project = h.core.change((work) => work.createProject({ name: "Northstar", repos: [{ repo: "acme/northstar" }] })).value.id
  const make = { type: "plan.create" as const, project, goal: "Launch it", key: "one-press" }
  const piece = (id: string, runner: string, after: string[] = []) => ({ id, title: id, text: "Do " + id, agent: "remy", runner, after })
  const pieces = [piece("a", "dev_mac"), piece("b", "dev_mac"), piece("c", "brain", ["a", "b"])]
  const saved = (id: string) => h.core.store.need("plan", id)
  const shown = (id: string) => h.read().plans!.find((p) => p.id === id)!
  const ready = async () => {
    const { id } = (await h.store.run(make))!
    h.core.change((work) => work.plans.drafted(id!, pieces))
    await vi.waitFor(() => expect(shown(id!).pieces).toHaveLength(3))
    return id!
  }
  return { ...h, make, pieces, saved, shown, ready }
}

const saveFeatures = [CORE, "plan.start", "plan.manual"]
async function teamSave() {
  const h = await open(true)
  const project = h.core.change((work) => {
    const folders = ["dev_mac", "dev_new"].map((runner) => ({ runner, folder: "here", name: "Studio" }))
    for (const { runner } of folders) h.core.store.add("runner", { id: runner, name: runner, kind: "mac", folders: [{ folder: "here", name: "Studio" }], codex: "managed", engines: ["codex"], parallel: 2, online: true })
    return work.createProject({ name: "Studio", folders }).id
  }).value
  await h.connect(saveFeatures)
  const pieces = ["a", "b"].map((id) => ({ id, title: id, text: "Check " + id, agent: "remy", runner: "dev_mac", after: [] }))
  const make = { type: "plan.manual" as const, project, goal: "Launch", key: crypto.randomUUID(), pieces }
  const lose = async (command: typeof make | { type: "plan.update"; plan: string; pieces: PlanDraftPiece[]; was: PlanDraftPiece[]; expect: number }, accepted: boolean) => {
    const mark = h.mac.sent.length
    const frames = () => h.mac.sent.slice(mark).filter((m) => m.type === "core.change")
    if (accepted) h.mac.deaf = true
    else h.hold()
    const saving = h.store.run(command)
    await vi.waitFor(() => expect(frames()).toHaveLength(1))
    if (!accepted) { h.take(); h.release() }
    h.drop()
    await h.connect(saveFeatures)
    expect(h.mac.sent.slice(mark).some((m) => m.type === "core.get" && m.query.op === "sync")).toBe(true)
    expect(frames()).toHaveLength(1)
    expect(await saving).toBeUndefined()
    expect(h.store.failure(command)).toBeUndefined()
    expect(h.error).toHaveBeenCalledWith(UNSURE)
    return frames
  }
  return { ...h, make, lose }
}

it.each(["drop", "edit", "lost answer"])("only a new press sends a manual Save after quick resync: %s", async (what) => {
  const h = await teamSave()
  const frames = await h.lose(h.make, what === "lost answer")
  const applied = h.core.store.all("plan")
  expect(applied).toHaveLength(what === "lost answer" ? 1 : 0)
  expect(h.read().plans).toHaveLength(applied.length)
  const next = what === "edit" ? { ...h.make, key: crypto.randomUUID(), goal: "Updated" } : h.make
  const result = await h.store.run(next)
  expect(frames()).toHaveLength(2)
  expect(frames()[0]).toMatchObject({ command: { op: "plan.manual" }, key: h.make.key })
  expect(frames()[1]).toMatchObject({ command: { op: "plan.manual", goal: next.goal }, key: next.key })
  const plans = h.core.store.all("plan")
  expect(plans).toHaveLength(1)
  expect(plans[0]).toMatchObject({ id: result!.id, goal: next.goal, state: "ready" })
  if (applied.length) expect(plans[0]).toEqual(applied[0])
  expect(h.core.store.all("thread")).toEqual([])
  expect(h.core.store.all("run")).toEqual([])
})

it.each(["drop", "edit", "lost answer"])("does not replay a repair Save on quick resync: %s", async (what) => {
  const h = await teamSave()
  const plan = (await h.store.run(h.make))!.id!
  const saved = () => h.core.store.need("plan", plan)
  const expectRevision = saved().revision
  h.core.change(() => h.core.store.set("runner", h.core.store.need("runner", "dev_mac"), { online: false }))
  await settle()
  const pieces = h.make.pieces.map((p) => ({ ...p, runner: "dev_new" }))
  const repair = { type: "plan.update" as const, plan, was: h.make.pieces, pieces, expect: expectRevision }
  const frames = await h.lose(repair, what === "lost answer")
  expect(frames()[0]).toMatchObject({ command: { op: "plan.update", pieces, expect: expectRevision } })
  const next = what === "edit" ? pieces.slice(0, 1) : pieces
  if (what === "lost answer") {
    expect(h.read().plans).toMatchObject([{ id: plan, pieces }])
    expect(saved().revision).toBeGreaterThan(expectRevision)
    expect(await h.store.run(repair)).toBeUndefined()
    expect(frames()).toHaveLength(1)
  } else {
    expect(saved().revision).toBe(expectRevision)
    expect(h.read().plans).toMatchObject([{ id: plan, pieces: repair.was }])
    expect(await h.store.run({ ...repair, pieces: next })).toBeDefined()
    expect(frames()).toHaveLength(2)
    expect(frames()[1]).toMatchObject({ command: { op: "plan.update", pieces: next, expect: expectRevision } })
  }
  expect(saved()).toMatchObject({ state: "ready", pieces: next })
  expect(h.core.store.all("thread")).toEqual([])
  expect(h.core.store.all("run")).toEqual([])
})

it("still retries an ordinary plan edit awaiting an answer", async () => {
  const h = await planned()
  const plan = await h.ready()
  h.hold()
  const pieces = h.pieces.slice(0, 1)
  const saving = h.store.run({ type: "plan.update", plan, pieces, was: h.pieces })
  h.take()
  h.release()
  h.drop()
  await h.connect([CORE, "plan.start"])
  expect(await saving).toBeDefined()
  const edits = h.mac.sent.filter((m) => m.type === "core.change" && m.command.op === "plan.update")
  expect(edits).toHaveLength(2)
  expect(edits[1]).toEqual(edits[0])
  expect(h.saved(plan).pieces).toEqual(pieces)
})

it("offers plans only where the brain has them, and makes one plan of one press", async () => {
  const h = await planned()
  expect(h.read().plans).toEqual([])
  expect(h.read().parallel).toMatchObject({ dev_mac: 2 })
  h.mac.deaf = true
  const first = h.store.run(h.make)
  await settle()
  h.drop()
  h.mac.sent.length = 0
  await h.connect([CORE])
  expect(h.read().plans).toBeUndefined()
  expect(await first).toBeUndefined()
  expect(h.store.failure(h.make)).toBeUndefined()
  expect(await h.store.run(h.make)).toBeUndefined()
  expect(h.store.failure(h.make)).toBe("unsent")
  expect(h.mac.sent.filter((message) => message.type === "core.change")).toEqual([])
  h.drop()
  await h.connect([CORE, "plan.start"])
  const { id } = (await h.store.run(h.make))!
  expect(h.core.store.all("plan").map((p) => p.id)).toEqual([id])
  await vi.waitFor(() => expect(h.read().plans).toMatchObject([{ id, title: "Launch it", state: "drafting" }]))
})

it("never saves over or starts a plan that changed somewhere else since he saw it", async () => {
  const h = await planned()
  const id = await h.ready()
  const theirs = h.pieces.map((p) => (p.id === "b" ? { ...p, text: "Do b well" } : p))
  // It changes while his own press is on its way.
  h.hold()
  const start = h.store.run({ type: "plan.start", plan: id, pieces: h.pieces })
  h.elsewhere({ op: "plan.update", plan: id, pieces: theirs })
  h.release()
  expect(await start).toBeUndefined()
  await vi.waitFor(() => expect(h.shown(id).pieces[1].text).toBe("Do b well"))
  expect(await h.store.run({ type: "plan.start", plan: id, pieces: h.pieces })).toBeUndefined()
  expect(await h.store.run({ type: "plan.update", plan: id, pieces: h.pieces.slice(0, 1), was: h.pieces })).toBeUndefined()
  expect(await h.store.run({ type: "plan.draft", plan: id, text: "Shorter", was: h.pieces })).toBeUndefined()
  expect(h.saved(id)).toMatchObject({ state: "ready", pieces: theirs })
  expect(h.shown(id).pieces).toEqual(theirs)
  expect(h.core.store.all("thread").filter((t) => t.plan)).toEqual([])
})

it("starts his last edit once it is saved, and once however often he presses", async () => {
  const h = await planned()
  const id = await h.ready()
  const mine = h.pieces.map((p) => (p.id === "a" ? { ...p, text: "Do a first" } : p))
  h.hold()
  const edit = h.store.run({ type: "plan.update", plan: id, pieces: mine, was: h.pieces })
  expect(h.shown(id).pieces[0].text).toBe("Do a first")
  const start = h.store.run({ type: "plan.start", plan: id, pieces: mine })
  h.release()
  expect(await edit).toBeDefined()
  expect(await start).toBeDefined()
  await h.store.run({ type: "plan.start", plan: id, pieces: mine })
  expect(h.saved(id).pieces.map((p) => [p.text, p.state])).toEqual([["Do a first", "going"], ["Do b", "going"], ["Do c", "waiting"]])
  expect(h.core.store.all("thread").filter((t) => t.plan)).toHaveLength(2)
  await vi.waitFor(() => expect(h.shown(id).state).toBe("started"))
})

it("says nothing stopped when he changes a plan while Remy writes its last line, and says so when he stops that", async () => {
  const h = await planned()
  const wrote = async (goal: string) => {
    const { id } = (await h.store.run({ ...h.make, goal, key: goal }))!, thread = h.saved(id!).thread!, run = h.runOf(thread)
    h.source.open(thread)
    h.core.change((work) => { work.moveRun(run.id, "running"); work.plans.drafted(id!, h.pieces) })
    h.core.change(() => h.core.store.append(thread, { type: "step", step: "draft", title: "Wrote the plan", tool: "draft_plan", state: "done" }, run.id))
    await vi.waitFor(() => expect(h.shown(id!).pieces).toHaveLength(3))
    await new Promise((next) => setTimeout(next, 5))
    return { id: id!, thread, run: run.id }
  }
  const ends = (run: string, thread: string) => h.core.change((work) => { work.say(thread, "Here is the", "agent", h.core.store.need("run", run)); work.moveRun(run, "stopped") })
  const shows = (thread: string) => h.source.entries(thread)!.flatMap((e) => (e.kind === "notice" || (e.kind === "say" && e.text) ? [e.text] : []))

  const changed = await wrote("Launch it")
  await h.store.run({ type: "plan.update", plan: changed.id, pieces: h.pieces.slice(0, 1), was: h.pieces })
  expect(h.core.store.need("run", changed.run).stopping).toBe(true)
  ends(changed.run, changed.thread)
  await vi.waitFor(() => expect(shows(changed.thread)).toEqual(["Here is the"]))
  await settle()
  expect(shows(changed.thread)).toEqual(["Here is the"])

  const stopped = await wrote("Launch it again")
  ends(stopped.run, stopped.thread)
  await vi.waitFor(() => expect(shows(stopped.thread)).toEqual(["Here is the", "Stopped"]))

  const pressed = await wrote("Launch it at last")
  const press = h.store.run({ type: "stop", thread: pressed.thread })
  await vi.waitFor(() => expect(h.core.store.need("run", pressed.run).stopping).toBe(true))
  await settle()
  ends(pressed.run, pressed.thread)
  await press
  await new Promise((next) => setTimeout(next, 5))
  await h.store.run({ type: "plan.rename", plan: pressed.id, title: "Launch day", was: "Launch it at last" })
  await settle()
  expect(shows(pressed.thread)).toEqual(["Here is the", "Stopped"])
})

it("asks a new connection for nothing until that connection says it has the core", async () => {
  const h = await open()
  await h.connect()
  h.drop()
  h.mac.sent.length = 0
  h.mac.online = true
  h.push({ type: "connection", state: "online" })
  h.push({ type: "features", types: ["bots.v1"] })
  await settle()
  expect(h.mac.sent).toEqual([])
})

it("loads at once when he asks again, though the first answer never came", async () => {
  const h = await open()
  h.hold()
  await h.connect()
  expect(h.read().loading).toBe(true)
  const first = h.take()
  h.source.reload()
  h.release()
  await settle()
  await h.start("Fix the build")
  expect(h.read()).toMatchObject({ threads: [{ title: "Fix the build" }] })
  first.forEach((deliver) => deliver())
  await settle()
  h.push({ type: "usage", usage: null })
  expect(h.read().threads).toHaveLength(1)
})

it("shows one comment for one press, and who wrote those from another app", async () => {
  const h = await open()
  await h.connect()
  const comments = [{ from: "agent", name: "Tracker bot", text: "Checked", at: 1000 }, { from: "other", name: "Priya", text: "Looks right", at: 2000 }, { from: "me", text: "Thanks", at: 3000 }]
  const issue = h.elsewhere({ op: "issue.import", issues: [{ title: "Example", source: { app: "tracker", id: "5" }, comments }] }).imported![0].issue
  h.source.open(issue)
  await settle()
  expect(h.read().issues[0].comments!.map((c) => c.name ?? c.by)).toEqual(["Tracker bot", "Priya", "me"])
  h.mac.deaf = true
  const sent = h.store.run({ type: "issue.comment", issue, text: "Thanks" })
  expect(h.read().issues[0].comments).toHaveLength(4)
  await settle()
  expect(h.read().issues[0].comments).toHaveLength(4)
  h.drop()
  await h.connect()
  await sent
  expect(h.read().issues[0].comments).toHaveLength(4)
})

it("keeps an open issue's comment corrections through late delivery and a removal while disconnected", async () => {
  const h = await open()
  const features = [CORE, "issue.comment.update"]
  await h.connect(features)
  const issue = h.elsewhere({ op: "issue.create", issue: { title: "Export" } }).made!
  h.source.open(issue)
  await settle()
  await h.store.run({ type: "issue.comment", issue, text: "Teh title" })
  const comments = () => h.read().issues[0].comments!
  const seq = comments()[0].seq!, comment = comments()[0].id
  const change = { type: "issue.comment.update", issue, seq, comment, was: "Teh title", text: "The title" } as const
  await h.store.run(change)
  expect(comments().map((c) => c.text)).toEqual(["The title"])
  const next = h.elsewhere({ op: change.type, issue, seq, comment, was: change.text, text: "The heading" })
  await settle()
  expect(comments().map((c) => c.text)).toEqual(["The heading"])
  h.drop()
  h.elsewhere({ op: change.type, issue, seq, comment, was: "The heading", text: null })
  await settle()
  await h.connect(features)
  expect(comments()).toEqual([])
  h.push({ type: "core.changed", revision: next.revision, changes: next.changes, events: next.events })
  expect(comments()).toEqual([])
})

it("refreshes earlier comments on reconnect without losing the part before the latest page", async () => {
  const h = await open()
  const features = [CORE, "issue.comment.update"]
  await h.connect(features)
  const issue = h.elsewhere({ op: "issue.create", issue: { title: "Long discussion" } }).made!
  h.source.open(issue)
  await settle()
  for (let i = 0; i < 60; i++) h.elsewhere({ op: "issue.comment", issue, text: "Note " + i })
  await settle()
  const comments = () => h.read().issues[0].comments!
  expect(comments()).toHaveLength(60)
  const first = comments()[0]
  h.drop()
  h.elsewhere({ op: "issue.comment.update", issue, seq: first.seq, comment: first.id, was: first.text, text: "Correction" })
  await settle()
  await h.connect(features)
  expect(comments()).toHaveLength(60)
  expect(comments()[0]).toEqual({ ...first, text: "Correction" })
  expect(comments().at(-1)?.text).toBe("Note 59")
})

it("replaces an open issue's history before showing an import under the same key", async () => {
  const h = await open()
  const features = [CORE, "issue.comment.update"]
  await h.connect(features)
  const issue = h.elsewhere({ op: "issue.create", issue: { title: "Original", body: "Old details" } }).made!
  h.source.open(issue)
  h.elsewhere({ op: "issue.comment", issue, text: "First" })
  const tail = h.elsewhere({ op: "issue.comment", issue, text: "Last" })
  await settle()
  const first = h.read().issues[0].comments![0]
  const edit = h.elsewhere({ op: "issue.comment.update", issue, seq: first.seq, comment: first.id, was: first.text, text: "Edited" })
  await settle()
  expect(h.read().issues[0].comments?.map(c => c.text)).toEqual(["Edited", "Last"])
  h.drop()
  h.elsewhere({ op: "issue.delete", issue })
  h.elsewhere({ op: "issue.import", issues: [{
    key: issue, title: "Replacement", body: "New details", source: { app: "tracker", id: "replacement" },
    comments: [{ from: "other", text: "New", at: 1000 }],
  }] })
  await settle()
  const displayed: string[] = []
  const off = h.source.subscribe(() => {
    const row = h.source.read().issues.find(i => i.id === issue)
    if (row?.title === "Replacement") displayed.push(...(row.comments ?? []).map(c => c.text))
  })
  await h.connect(features)
  for (const old of [edit, tail]) h.push({ type: "core.changed", revision: old.revision, changes: old.changes, events: old.events })
  off()
  expect(h.read().issues[0]).toMatchObject({ id: issue, title: "Replacement", body: "New details", comments: [{ text: "New" }] })
  expect(new Set(displayed)).toEqual(new Set(["New"]))
})

it("recovers a native discussion after both reads time out and a new post succeeds", async () => {
  const h = await open()
  await h.connect()
  const issue = h.elsewhere({ op: "issue.create", issue: { title: "Review" } }).made!
  h.elsewhere({ op: "issue.comment", issue, text: "Earlier" })
  await settle()
  let reads = 0
  h.before(message => {
    if (message.type === "core.get" && message.query.op === "read" && message.query.id === issue) reads++
  })
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  h.mac.deaf = true
  h.source.open(issue)
  await vi.advanceTimersByTimeAsync(65_000)
  expect(reads).toBe(2)
  expect(h.read().issues[0].comments).toBeUndefined()
  vi.useRealTimers()
  h.mac.deaf = false
  expect(await h.store.run({ type: "issue.comment", issue, text: "Later" })).toBeDefined()
  await settle()
  expect(reads).toBe(3)
  expect(h.read().issues[0].comments?.map(c => c.text)).toEqual(["Earlier", "Later"])
})

it.each(["post", "description", "replacement"])("checks a pending description save before Start after a %s", async change => {
  const h = await open()
  await h.connect()
  const draft = { key: "BUG-20", source: { app: "tracker", id: "20" }, title: "Review", body: "Before" }
  const issue = h.elsewhere({ op: "issue.import", issues: [draft] }).imported![0].issue
  await settle()
  h.source.open(issue)
  await settle()
  const store = new WorkStore(h.source, h.error, undefined, () => h.client.words)
  const field = lineAt(h.client.words, "comment:" + issue, h.source.commentTarget(issue))
  field.write("Thanks")
  h.hold()
  const sent = field.send((text, key) => store.run({ type: "issue.comment", issue, text, key }))
  const [post] = h.take()
  h.client.words.set("issue:" + issue + ":body", { text: "Mine", was: "Before" })
  const start = store.run({ type: "issue.update", issue, patch: { assignee: "remy", state: "doing" } })
  post()
  const revision = h.core.store.need("issue", issue).revision
  if (change === "description") h.elsewhere({ op: "issue.update", issue, set: { body: "Other" } })
  if (change === "replacement") {
    h.elsewhere({ op: "issue.delete", issue })
    h.elsewhere({ op: "issue.import", issues: [draft] })
  }
  h.release()
  expect(await sent).toBe(true)
  expect(Boolean((await start)?.id)).toBe(change === "post")
  const edits = h.mac.sent.flatMap(m => m.type === "core.change" && m.command.op === "issue.update" ? [m.command.expect] : [])
  expect(edits).toEqual(change === "post" ? [revision] : [])
  expect(h.core.store.body(issue)).toBe(change === "post" ? "Mine" : change === "description" ? "Other" : "Before")
  expect(h.core.store.all("run", { issue })).toHaveLength(change === "post" ? 1 : 0)
})

it.each(["assignment", "start", "same"])("checks a returned comment behind whitespace on a closed card before %s", async action => {
  const h = await open()
  await h.connect()
  const draft = { key: "BUG-21", source: { app: "tracker", id: "21" }, title: "Review" }
  const issue = h.elsewhere({ op: "issue.import", issues: [draft] }).imported![0].issue
  await settle()
  const store = new WorkStore(h.source, h.error, undefined, () => h.client.words)
  const field = () => lineAt(h.client.words, "comment:" + issue, h.source.commentTarget(issue))
  field().write("Original only")
  h.drop()
  let original = ""
  const sent = field().send((text, key) => {
    original = key
    return store.run({ type: "issue.comment", issue, text, key })
  })
  field().write(" ")
  expect(await sent).toBe(false)
  const same = action === "same"
  if (!same) {
    h.elsewhere({ op: "issue.delete", issue })
    h.elsewhere({ op: "issue.import", issues: [draft] })
  }
  await settle()
  await h.connect()
  expect(field().conflict(true)).toBe(!same)
  const before = h.mac.sent.length
  const result = action === "start"
    ? await store.run({ type: "thread.start", issue, agent: "remy", text: "Start" })
    : await store.run({ type: "issue.update", issue, patch: { assignee: "remy", state: "doing" } })
  expect(Boolean(result?.id)).toBe(same)
  if (same) {
    const posts = h.mac.sent.slice(before).flatMap(m => m.type === "core.change" && m.command.op === "issue.comment" ? [m.key] : [])
    expect(posts).toEqual([original])
  } else {
    expect(h.mac.sent.slice(before).filter(m => m.type === "core.change")).toEqual([])
    expect(field().snapshot().all.map(line => line.text)).toEqual([" ", "Original only"])
  }
  expect(h.core.store.all("run", { issue })).toHaveLength(same ? 1 : 0)
})

it.each(["assignment", "start", "unchanged"])("keeps an unanswered composer draft with its discussion before %s", async action => {
  const h = await open()
  await h.connect()
  const store = new WorkStore(h.source, h.error, undefined, () => h.client.words)
  const draft = { key: "BUG-16", source: { app: "tracker", id: "16" }, created_at: 1000 }
  const issue = h.elsewhere({ op: "issue.import", issues: [{ ...draft, title: "Original" }] }).imported![0].issue
  h.source.open(issue)
  await settle()
  const comment = () => lineAt(h.client.words, "comment:" + issue, h.source.commentTarget(issue))
  comment().write("Original only")
  h.hold()
  const sent = comment().send((text, key) => store.run({ type: "issue.comment", key, issue, text }))
  h.take()
  h.release()
  h.drop()
  if (action !== "unchanged") {
    h.elsewhere({ op: "issue.delete", issue })
    h.elsewhere({ op: "issue.import", issues: [{ ...draft, title: "Replacement" }] })
  }
  await settle()
  await h.connect()
  const same = action === "unchanged"
  expect(await sent).toBe(same)
  expect(comment().read()).toBe(same ? "" : "Original only")
  if (same) comment().write("Before starting")
  const before = h.mac.sent.length
  const result = action === "start"
    ? await store.run({ type: "thread.start", issue, agent: "remy", text: "Start" })
    : await store.run({ type: "issue.update", issue, patch: { assignee: "remy", state: "doing" } })
  expect(Boolean(result?.id)).toBe(same)
  const writes = h.mac.sent.slice(before).filter(m => m.type === "core.change")
  if (!same) expect(writes).toEqual([])
  expect(comment().read()).toBe(same ? "" : "Original only")
  expect(store.read().issues.find(i => i.id === issue)?.comments?.map(c => c.text)).toEqual(same ? ["Original only", "Before starting"] : [])
  expect(h.core.store.all("run", { issue })).toHaveLength(same ? 1 : 0)
})

it.each([false, true])("checks the discussion after the sync snapshot unless the press already succeeded (%s)", async accepted => {
  const h = await open()
  await h.connect()
  const draft = { key: "BUG-18", title: "Review", source: { app: "tracker", id: "18" }, created_at: 1000 }
  const issue = h.elsewhere({ op: "issue.import", issues: [draft] }).imported![0].issue
  await settle()
  h.source.open(issue)
  await settle()
  const store = new WorkStore(h.source, h.error, undefined, () => h.client.words)
  const field = () => lineAt(h.client.words, "comment:" + issue, h.source.commentTarget(issue))
  field().write("Only for the original")
  h.hold()
  const sent = field().send((text, key) => store.run({ type: "issue.comment", issue, key, text }))
  const [first] = h.take()
  h.release()
  if (accepted) {
    h.mac.deaf = true
    first()
  }
  h.drop()
  await settle()
  let replayed = false
  h.before(message => {
    if (message.type !== "core.change" || message.command.op !== "issue.comment") return
    replayed = true
    h.elsewhere({ op: "issue.delete", issue })
    h.elsewhere({ op: "issue.import", issues: [draft] })
  })
  await h.connect()
  expect(replayed).toBe(true)
  expect(await sent).toBe(accepted)
  const posts = h.mac.sent.filter(m => m.type === "core.change" && m.command.op === "issue.comment")
  expect(posts).toHaveLength(2)
  expect(posts[1]).toEqual(posts[0])
  expect(field().read()).toBe(accepted ? "" : "Only for the original")
  expect(field().conflict()).toBe(!accepted)
  const read = h.core.handle({ type: "core.get", id: "check", query: { op: "read", kind: "issue", id: issue } }, "mac")
  expect(read.type === "core" && read.events?.map(e => e.body.type)).toEqual(["changed"])
  expect(store.read().issues.find(i => i.id === issue)?.comments).toEqual([])
})

it.each(["assignment", "start"])("saves an offline draft on a closed unchanged import before %s", async action => {
  const h = await open()
  await h.connect()
  const store = new WorkStore(h.source, h.error, undefined, () => h.client.words)
  const issue = h.elsewhere({ op: "issue.import", issues: [{ title: "Review", source: { app: "tracker", id: "19" } }] }).imported![0].issue
  const close = h.source.open(issue)
  await settle()
  const field = lineAt(h.client.words, "comment:" + issue, h.source.commentTarget(issue))
  h.drop()
  field.write("Before starting")
  let original = ""
  expect(await field.send((text, key) => {
    original = key
    return store.run({ type: "issue.comment", issue, key, text })
  })).toBe(false)
  await h.connect()
  close()
  const result = action === "start"
    ? await store.run({ type: "thread.start", issue, agent: "remy", text: "Start" })
    : await store.run({ type: "issue.update", issue, patch: { assignee: "remy", state: "doing" } })
  expect(result?.id).toBeDefined()
  const posts = h.mac.sent.flatMap(m => m.type === "core.change" && m.command.op === "issue.comment" ? [m.key] : [])
  expect(posts).toEqual([original])
  expect(field.read()).toBe("")
  h.source.open(issue)
  await settle()
  expect(store.read().issues.find(i => i.id === issue)?.comments?.map(c => c.text)).toEqual(["Before starting"])
  expect(h.core.store.all("run", { issue })).toHaveLength(1)
})

it.each([[0, 1], [1, 1], [0, 3], [1, 3]])("keeps both pending posts across an unrelated revision (press %i first)", async (first, gap) => {
  const h = await open()
  await h.connect()
  const issue = h.elsewhere({ op: "issue.import", issues: [{ title: "Review", source: { app: "tracker", id: "17" } }] }).imported![0].issue
  h.source.open(issue)
  await settle()
  for (let i = 0; i < gap; i++) h.elsewhere({ op: "issue.create", issue: { title: "Unrelated" } })
  h.hold()
  const sent = [1, 2].map(() => h.store.run({ type: "issue.comment", issue, text: "Thanks" }))
  const deliver = h.take()
  h.release()
  const both = () => expect(h.read().issues.find(i => i.id === issue)?.comments?.map(c => c.text)).toEqual(["Thanks", "Thanks"])
  both()
  for (const i of [first, 1 - first]) {
    deliver[i]()
    expect(await sent[i]).toEqual({})
    both()
    await settle()
    both()
  }
})

it.each([true, false])("never counts an older own comment in a late first read as an echo", async settled => {
  const h = await open()
  await h.connect()
  const issue = h.elsewhere({ op: "issue.create", issue: { title: "Review" } }).made!
  h.elsewhere({ op: "issue.comment", issue, text: "Thanks" })
  if (settled) await settle()
  h.hold()
  h.source.open(issue)
  const initial = h.take()
  const sent = [1, 2].map(() => h.store.run({ type: "issue.comment", issue, text: "Thanks" }))
  const deliver = h.take()
  h.release()
  const count = () => h.read().issues.find(i => i.id === issue)?.comments?.length
  expect(count()).toBe(2)
  initial.forEach(send => send())
  await settle()
  expect(count()).toBe(3)
  for (const i of [0, 1]) {
    deliver[i]()
    expect(await sent[i]).toEqual({})
    expect(count()).toBe(3)
  }
})

it("does not show or replay an unanswered post on a replacement with the same source", async () => {
  const h = await open()
  await h.connect()
  const draft = { key: "BUG-15", source: { app: "tracker", id: "15" }, created_at: 1000 }
  const issue = h.elsewhere({ op: "issue.import", issues: [{ ...draft, title: "Original" }] }).imported![0].issue
  h.source.open(issue)
  await settle()
  h.hold()
  const sent = h.store.run({ type: "issue.comment", issue, text: "For the original" })
  expect(h.read().issues[0].comments?.map(c => c.text)).toEqual(["For the original"])
  h.take()
  h.release()
  h.drop()
  h.elsewhere({ op: "issue.delete", issue })
  h.elsewhere({ op: "issue.import", issues: [{ ...draft, title: "Replacement" }] })
  await settle()
  const mixed: string[] = []
  const off = h.store.subscribe(() => {
    const shown = h.read().issues[0]
    if (shown?.title === "Replacement") for (const c of shown.comments ?? []) mixed.push(c.text)
  })
  await h.connect()
  expect(await sent).toBeUndefined()
  off()
  expect(mixed).toEqual([])
  expect(h.read().issues[0]).toMatchObject({ title: "Replacement", comments: [] })
  expect(h.mac.sent.filter(m => m.type === "core.change" && m.command.op === "issue.comment")).toHaveLength(1)
})

it("retries a missing discussion once, then restores the loaded pages on the next online change", async () => {
  const h = await open()
  await h.connect()
  const comments = Array.from({ length: 70 }, (_, i) => ({ from: "me", text: "Note " + i, at: i }))
  const issue = h.elsewhere({ op: "issue.import", issues: [{ title: "Review", source: { app: "tracker", id: "12" }, comments }] }).imported![0].issue
  h.source.open(issue)
  await settle()
  await h.source.earlier(issue)!()
  const shown = () => h.read().issues.find(i => i.id === issue)!.comments
  expect(shown()).toHaveLength(70)
  let reads = 0
  h.before(message => {
    if (message.type === "core.get" && message.query.op === "read" && message.query.id === issue) reads++
  })
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  h.mac.deaf = true
  h.elsewhere({ op: "issue.create", issue: { title: "Unrelated" } })
  h.elsewhere({ op: "issue.comment", issue, text: "First" })
  await vi.advanceTimersByTimeAsync(65_000)
  expect(reads).toBe(2)
  expect(shown()).toBeUndefined()
  vi.useRealTimers()
  h.mac.deaf = false
  h.elsewhere({ op: "issue.comment", issue, text: "Second" })
  await settle()
  expect(shown()?.map(c => c.text)).toEqual([...comments.map(c => c.text), "First", "Second"])
  expect(h.source.earlier(issue)).toBeUndefined()
})

it("restores the loaded pages of an imported issue when more comments arrive offline", async () => {
  const h = await open()
  await h.connect()
  const comments = Array.from({ length: 70 }, (_, i) => ({ from: "other", text: "Note " + i, at: i }))
  const imported = { key: "BUG-7", title: "Review", source: { app: "tracker", id: "7" }, created_at: 1000, comments }
  const issue = h.elsewhere({ op: "issue.import", issues: [imported] }).imported![0].issue
  h.source.open(issue)
  await settle()
  await h.source.earlier(issue)!()
  h.drop()
  h.elsewhere({ op: "issue.comment", issue, text: "Another" })
  await settle()
  await h.connect()
  expect(h.read().issues[0].comments?.map(c => c.text)).toEqual([...comments.map(c => c.text), "Another"])
  expect(h.source.earlier(issue)).toBeUndefined()
})

it("ignores an old issue read when the same source and creation time have been imported again", async () => {
  const h = await open()
  await h.connect()
  const imported = { key: "BUG-8", title: "Review", source: { app: "tracker", id: "8" }, created_at: 1000 }
  const issue = h.elsewhere({ op: "issue.import", issues: [{ ...imported, comments: [{ from: "me", text: "Old", at: 1000 }] }] }).imported![0].issue
  await settle()
  h.mac.deaf = true
  h.source.open(issue)
  const pending = h.mac.sent.at(-1)!
  expect(pending).toMatchObject({ type: "core.get", query: { op: "read", kind: "issue", id: issue } })
  const old = h.core.handle(pending, "mac")
  h.mac.online = false
  h.elsewhere({ op: "issue.delete", issue })
  h.elsewhere({ op: "issue.import", issues: [{ ...imported, title: "Imported again", comments: [] }] })
  await settle()
  h.mac.online = true
  h.mac.deaf = false
  h.source.reload()
  await settle()
  h.push(old)
  await settle()
  expect(h.read().issues[0]).toMatchObject({ title: "Imported again", comments: [] })
})

it("replaces a watched discussion even when the import lands just after the sync snapshot", async () => {
  const h = await open()
  await h.connect()
  const base = { key: "BUG-9", source: { app: "tracker", id: "9" }, created_at: 1000 }
  const note = (text: string) => ({ from: "me", text, at: 1000 })
  const issue = h.elsewhere({ op: "issue.import", issues: [{ ...base, title: "Original", body: "Old details", comments: [note("Old"), note("Tail")] }] }).imported![0].issue
  h.source.open(issue)
  await settle()
  const mixed: string[] = []
  const off = h.source.subscribe(() => {
    const row = h.source.read().issues.find(i => i.id === issue)
    if (row?.title !== "Replacement") return
    if (row.body === "Old details") mixed.push(row.body)
    for (const c of row.comments ?? []) if (c.text !== "New") mixed.push(c.text)
  })
  h.drop()
  let replaced = false
  h.before(message => {
    if (replaced || message.type !== "core.get" || message.query.op !== "read") return
    replaced = true
    h.elsewhere({ op: "issue.delete", issue })
    const next = h.elsewhere({ op: "issue.import", issues: [{ ...base, title: "Replacement", body: "New details", comments: [note("New")] }] })
    h.push({ type: "core.changed", revision: next.revision, changes: next.changes, events: [] })
  })
  await h.connect()
  off()
  expect(mixed).toEqual([])
  expect(h.read().issues[0]).toMatchObject({ title: "Replacement", body: "New details", comments: [{ text: "New" }] })
})

it("ignores a previous issue's edits batched ahead of the replacement already read", async () => {
  const h = await open()
  const features = [CORE, "issue.comment.update"]
  await h.connect(features)
  const draft = { key: "BUG-11", title: "Export", source: { app: "tracker", id: "11" } }
  const note = (text: string) => ({ from: "me", text, at: 1000 })
  const issue = h.elsewhere({ op: "issue.import", issues: [{ ...draft, comments: [note("Old")] }] }).imported![0].issue
  h.source.open(issue)
  await settle()
  const first = h.read().issues[0].comments![0]
  expect(first.seq).toBe(2)
  h.drop()
  const edit = h.elsewhere({ op: "issue.comment.update", issue, seq: first.seq, comment: first.id, was: first.text, text: "Old correction" })
  const tail = h.elsewhere({ op: "issue.comment", issue, text: "Old tail" })
  h.elsewhere({ op: "issue.delete", issue })
  const next = h.elsewhere({ op: "issue.import", issues: [{ ...draft, comments: [note("New")] }] })
  await settle()
  await h.connect(features)
  const comments = () => h.read().issues.find(i => i.id === issue)?.comments?.map(c => c.text)
  expect(comments()).toEqual(["New"])
  const added = h.elsewhere({ op: "issue.comment", issue, text: "More" })
  h.push({ type: "core.changed", revision: added.revision, changes: added.changes, events: [...edit.events!, ...tail.events!, ...next.events!, ...added.events!] })
  await vi.waitFor(() => expect(comments()).toEqual(["New", "More"]))
})

it("keeps the first loaded comment across a second drop during history recovery", async () => {
  const h = await open()
  await h.connect()
  const notes = Array.from({ length: 110 }, (_, i) => ({ from: "other", text: "Note " + i, at: i }))
  const issue = h.elsewhere({ op: "issue.import", issues: [{ title: "Review", source: { app: "tracker", id: "10" }, comments: notes }] }).imported![0].issue
  h.source.open(issue)
  await settle()
  while (h.source.earlier(issue)) await h.source.earlier(issue)!()
  expect(h.read().issues[0].comments).toHaveLength(110)
  h.drop()
  const added = Array.from({ length: 7 }, (_, i) => "Extra " + i)
  for (const text of added) h.elsewhere({ op: "issue.comment", issue, text })
  await settle()
  let interrupted = false
  h.before(message => {
    if (interrupted || message.type !== "core.get" || message.query.op !== "events" || !message.query.before) return
    interrupted = true
    h.drop()
  })
  await h.connect()
  expect(interrupted).toBe(true)
  await h.connect()
  expect(h.read().issues[0].comments?.map(c => c.text)).toEqual([...notes.map(c => c.text), ...added])
  expect(h.source.earlier(issue)).toBeUndefined()
})

it("keeps an open issue's whole description when it changes elsewhere", async () => {
  const h = await open()
  await h.connect()
  const issue = (await h.store.run({ type: "issue.create", title: "Example", patch: { body: "First\nSecond" } }))!.id!
  h.source.open(issue)
  await vi.waitFor(() => expect(h.read().issues[0].body).toBe("First\nSecond"))
  const body = "Updated ".repeat(30) + "end of description"
  h.elsewhere({ op: "issue.update", issue, set: { body } })
  await vi.waitFor(() => expect(h.read().issues[0].body).toBe(body))
})

it("finds and loads conversations older than the first ones", async () => {
  const h = await open()
  for (let n = 0; n < 270; n++) h.elsewhere({ op: "thread.create", title: "Chat " + n })
  await settle()
  await h.connect()
  expect(h.read().threads).toHaveLength(60)
  await h.source.find("chat 3")
  expect(h.read().threads.map((t) => t.title)).toContain("Chat 3")
  await h.source.older()!()
  await h.source.older()!()
  expect(h.read().threads).toHaveLength(270)
  expect(h.source.older()).toBeUndefined()
})

it("counts an older project's task when opening its issue brings the task into view", async () => {
  const h = await open()
  const project = h.core.change((work) => work.createProject({ name: "Northstar" })).value.id
  const issue = h.elsewhere({ op: "issue.create", issue: { title: "Plan the launch", project } }).made!
  const task = h.elsewhere({ op: "thread.create", issue, project, text: "Check the dates" }).made!
  h.core.change((work) => {
    const run = h.runOf(task)
    work.moveRun(run.id, "running")
    h.core.store.set("run", h.core.store.need("run", run.id), { usage: { input: 30, output: 10 } })
    work.moveRun(run.id, "done")
    h.core.store.set("thread", h.core.store.need("thread", task), { last_at: 1 })
  })
  for (let n = 0; n < 200; n++) h.elsewhere({ op: "run.stop", thread: h.elsewhere({ op: "thread.create", text: "Later " + n }).made! })
  await settle()
  await h.connect()
  const shown = () => h.read().threads.find((t) => t.id === task)
  expect(shown()).toBeUndefined()
  h.source.open(issue)
  await vi.waitFor(() => expect(shown()?.spent).toMatchObject({ tokens: 40, runs: 1, reported: 1 }))
})

it("asks for his latest chat first and counts the open task before batching the other histories", async () => {
  const h = await open()
  const { store } = h.core
  h.core.change((work) => {
    const project = work.createProject({ name: "Northstar" }).id
    const chat = work.createThread({ title: "Weekend" }).id
    store.set("thread", store.need("thread", chat), { last_at: 1 })
    const done = (thread: string, id: string) => store.add("run", {
      id, thread, agent: "remy", runner: "brain", title: "Check", state: "done", root: id, depth: 0, access: "read", usage: { input: 8, output: 2 },
    })
    for (let i = 0; i < 10; i++) done(work.createThread({ title: "Check " + i, project }).id, "run_old_" + i)
    for (let i = 0; i < 49; i++) work.createThread({ title: "Newer " + i })
    const recent = work.createThread({ title: "Today" }).id
    for (let i = 0; i < 200; i++) done(recent, "run_recent_" + i)
  })
  await settle()

  const tasks = () => h.read().threads.filter((t) => t.project)
  const counts = new Set<number>()
  const off = h.source.subscribe(() => counts.add(tasks().filter((t) => t.spent).length))
  const lists: string[] = []
  let selected = ""
  h.before((message) => {
    if (message.type !== "core.get" || message.query.op !== "list") return
    const query = message.query
    if (query.kind === "thread" && query.agent === "remy") lists.push("chat")
    if (query.kind !== "run") return
    lists.push(query.thread ?? "recent")
    if (!query.thread) {
      selected = tasks().at(-1)!.id
      h.source.open(selected)
    }
  })
  await h.connect()
  await vi.waitFor(() => expect(counts.has(10)).toBe(true))
  off()
  expect(lists.slice(0, 3)).toEqual(["chat", "recent", selected])
  expect(lists).toHaveLength(12)
  expect([...counts]).toEqual([0, 1, 10])
  expect(tasks().map((t) => t.spent?.tokens)).toEqual(Array(10).fill(10))
})

it.each([1, 2])("retries the first run list just once without another change (%i failures)", async (failures) => {
  const h = await open()
  const id = h.core.change((work) => {
    const project = work.createProject({ name: "Northstar" }).id
    const thread = work.createThread({ title: "Check", project }).id
    h.core.store.add("run", {
      id: "run_old", thread, agent: "remy", runner: "brain", title: "Check", state: "done", root: "run_old", depth: 0, access: "read", usage: { input: 8, output: 2 },
    })
    return thread
  }).value
  await settle()

  let attempts = 0
  h.before((message) => {
    if (message.type !== "core.get" || message.query.op !== "list" || message.query.kind !== "run" || message.query.thread) return
    if (++attempts <= failures) h.push({ type: "error", id: message.id, error: "offline" })
  })
  await h.connect()
  await vi.waitFor(() => expect(attempts).toBe(2))
  await settle()
  expect(attempts).toBe(2)
  expect(h.read().threads.find((t) => t.id === id)?.spent?.tokens).toBe(failures === 1 ? 10 : undefined)
})

it.each([1, 2])("keeps the replacement history's retry when a stale run list finishes (%i failures)", async (failures) => {
  const h = await open()
  const project = h.core.change((work) => work.createProject({ name: "Northstar" })).value.id
  const id = h.elsewhere({ op: "thread.create", text: "Check", project }).made!
  h.core.change((work) => {
    const run = h.runOf(id)
    work.moveRun(run.id, "running")
    h.core.store.set("run", h.core.store.need("run", run.id), { usage: { input: 8, output: 2 } })
    work.moveRun(run.id, "done")
  })
  await settle()

  let first: string | undefined
  let opens = 0, attempts = 0
  h.before((message) => {
    if (message.type !== "core.get") return
    const query = message.query
    if (query.op === "sync") h.push({ type: "core", id: message.id, reset: true })
    if (query.op === "open") opens++
    if (query.op !== "list" || query.kind !== "run" || query.thread) return
    if (!first) {
      first = message.id
      h.mac.deaf = true
    } else if (++attempts <= failures) h.push({ type: "error", id: message.id, error: "offline" })
  })
  await h.connect()
  expect(first).toBeDefined()
  h.mac.deaf = false
  h.source.reload()
  await settle()
  expect(opens).toBe(2)
  expect(attempts).toBe(0)
  h.push({ type: "core", id: first, changes: [] })
  await vi.waitFor(() => expect(attempts).toBe(2))
  await settle()
  expect(attempts).toBe(2)
  expect(h.read().threads.find((t) => t.id === id)?.spent?.tokens).toBe(failures === 1 ? 10 : undefined)
})

it("counts a project task's tokens only once every run of it is here", async () => {
  const h = await open()
  const project = h.core.change((work) => work.createProject({ name: "Northstar" })).value.id
  const task = (text: string) => h.elsewhere({ op: "thread.create", text, project }).made!
  const report = (thread: string, tokens: number, session?: string) => h.core.change((work) => {
    const run = h.core.store.all("run", { thread }).at(0)!
    if (run.state === "queued") work.moveRun(run.id, "running")
    h.core.store.set("run", h.core.store.need("run", run.id), { usage: { input: tokens, output: 0, session } })
    if (run.state === "queued") work.moveRun(run.id, "done")
  })
  const old = task("Plan the launch")
  report(old, 100, "talk")
  h.elsewhere({ op: "thread.send", thread: old, text: "Go on" })
  report(old, 250, "talk")
  for (let n = 0; n < 230; n++) h.elsewhere({ op: "thread.send", thread: old, text: "More" }) && report(old, 1)
  const recent = task("Read the notes")
  report(recent, 40)
  await settle()

  await h.connect()
  const spent = (id: string) => h.read().threads.find((t) => t.id === id)?.spent
  await vi.waitFor(() => expect(spent(old)).toEqual({ tokens: 480, runs: 232, reported: 232, breakdown: { input: 480, output: 0 } }))
  expect(spent(recent)).toEqual({ tokens: 40, runs: 1, reported: 1, breakdown: { input: 40, output: 0 } })
  const lists = h.mac.sent.filter((m) => m.type === "core.get" && m.query.op === "list" && m.query.kind === "run")
  expect(lists.map((m) => m.type === "core.get" && "thread" in m.query && m.query.thread)).toEqual([false, old, old])

  // What it used while this Mac was away is added when it is back.
  h.drop()
  h.elsewhere({ op: "thread.send", thread: recent, text: "Again" })
  report(recent, 60)
  await h.connect()
  await vi.waitFor(() => expect(spent(recent)).toEqual({ tokens: 100, runs: 2, reported: 2, breakdown: { input: 100, output: 0 } }))
})

it("brings his latest chat with Remy from behind everything opened, and still counts a task's every run", async () => {
  const h = await open()
  const project = h.core.change((work) => work.createProject({ name: "Northstar" })).value.id
  const bot = h.core.change((work) => work.createAgent({ name: "Scout", instructions: "Watch" })).value.id
  const done = (thread: string) => h.core.change((work) => {
    const run = h.core.store.all("run", { thread, state: ["queued"] }).at(0)!
    work.moveRun(run.id, "running")
    h.core.store.set("run", h.core.store.need("run", run.id), { usage: { input: 1, output: 0 } })
    work.moveRun(run.id, "done")
  })
  const make = (text: string, more: object = {}) => { const id = h.elsewhere({ op: "thread.create", text, ...more }).made!; done(id); return id }
  const chat = make("Plan my trip")
  const task = make("Plan the launch", { project })
  for (let n = 0; n < 210; n++) { h.elsewhere({ op: "thread.send", thread: task, text: "More" }); done(task) }
  for (let n = 0; n < 70; n++) make("Look " + n, { agent: bot })
  await settle()

  await h.connect()
  await vi.waitFor(() => expect(h.read().threads.map((t) => t.id)).toContain(chat))
  await vi.waitFor(() => expect(h.source.older()).toBeTypeOf("function"))
  await h.source.older()!()
  await vi.waitFor(() => expect(h.read().threads.find((t) => t.id === task)?.spent).toEqual({ tokens: 211, runs: 211, reported: 211, breakdown: { input: 211, output: 0 } }))
})

it("counts nothing yet while a task's older runs are still missing, and goes on once connected again", async () => {
  const h = await open()
  const project = h.core.change((work) => work.createProject({ name: "Northstar" })).value.id
  const old = h.elsewhere({ op: "thread.create", text: "Plan the launch", project }).made!
  const done = () => h.core.change((work) => { const run = h.core.store.all("run", { thread: old }).at(0)!; work.moveRun(run.id, "running"); h.core.store.set("run", h.core.store.need("run", run.id), { usage: { input: 1, output: 0 } }); work.moveRun(run.id, "done") })
  done()
  for (let n = 0; n < 210; n++) { h.elsewhere({ op: "thread.send", thread: old, text: "More" }); done() }
  await settle()
  h.before((message) => { if (message.type === "core.get" && message.query.op === "list" && message.query.thread === old) h.mac.deaf = true })
  await h.connect()
  expect(h.read().threads[0].spent).toBeUndefined()
  h.drop()
  h.before(() => {})
  await h.connect()
  await vi.waitFor(() => expect(h.read().threads[0].spent).toEqual({ tokens: 211, runs: 211, reported: 211, breakdown: { input: 211, output: 0 } }))
})

it("shows every command a task ran on another computer, also those from before the lines that are here", async () => {
  const h = await open()
  await h.connect()
  const id = await h.start("Fix the sum")
  const { store } = h.core, run = h.runOf(id)
  h.core.change((work) => work.moveRun(run.id, "running"))
  const ran = (step: string, detail: string, state: "started" | "done" | "failed", tool = "command") => h.core.change(() => store.append(id, { type: "step", step, title: "Ran a command", state, tool, detail }, run.id))
  ran("a", "git status", "started")
  ran("a", "git status", "done")
  for (let i = 0; i < 60; i++) ran("read" + i, "src/sum.ts", "done", "read")
  ran("b", "npm test", "failed")
  h.source.open(id)
  await vi.waitFor(() => expect(h.source.entries(id)?.length).toBeTruthy())
  expect(h.source.earlier(id)).toBeDefined()
  const reads = () => h.mac.sent.filter((m) => m.type === "core.get" && m.query.op === "events" && m.query.limit === 200).length
  const shown = async () => (await h.source.commands(id)).map(({ output, failed }) => output + (failed ? " failed" : ""))
  expect(await Promise.all([shown(), shown()])).toEqual([1, 2].map(() => ["git status", "npm test failed"]))
  expect(reads()).toBe(1)
  ran("c", "npm run build", "done")
  await settle()
  expect(await shown()).toEqual(["git status", "npm test failed", "npm run build"])
})

it("reads what a command printed from its computer, all of it, and says in plain words when it can't", async () => {
  const h = await open()
  await h.connect()
  const id = await h.start("Fix the sum")
  const run = h.runOf(id)
  h.core.change((work) => work.moveRun(run.id, "running"))
  const step = (state: "started" | "done", more: object) => h.core.change(() => h.core.store.append(id, { type: "step", step: "e4", title: state === "done" ? "Ran npm test" : "Running npm test", state, full: true, ...more }, run.id))
  const last = async () => { await settle(); const e = h.source.entries(id)?.at(-1); return e?.kind === "steps" ? e.items.at(-1) : undefined }
  h.source.open(id)
  step("started", { tool: "command", detail: "npm test" })
  expect(await last()).toMatchObject({ text: "Running npm test", output: "npm test", command: true, more: true, id: { run: run.id, step: "e4" }, going: expect.any(Number) })
  // The end leaves out what the beginning said.
  step("done", { exit: 1, ms: 2_300 })
  const ended = await last()
  expect(ended).toMatchObject({ text: "Ran npm test", output: "npm test", command: true, more: true, exit: 1, ms: 2_300 })
  expect(ended).not.toHaveProperty("going")
  expect(await h.source.commands(id)).toEqual([ended])

  let answer: (message: { step?: string; offset?: number }) => object = () => ({})
  h.before((message) => {
    h.mac.deaf = message.type === "core.fetch"
    if (message.type === "core.fetch") queueMicrotask(() => h.push({ id: message.id, ...answer(message as object) }))
  })
  answer = ({ offset }) => ({ type: "core", revision: 1, text: offset ? "2 failed\n" : "1 passed\n", ...(!offset && { next: 9 }) })
  expect(await h.source.output({ run: run.id, step: "e4" })).toBe("1 passed\n2 failed\n")
  answer = () => ({ type: "core", revision: 1, text: '{"step":"e4","text":"1 passed"}\n{"step":"e2","error":"Gone","gone":true}\n', next: 2 })
  expect(await h.source.printed(run.id)).toEqual({ printed: [{ step: "e4", text: "1 passed" }, { step: "e2", error: "Gone", gone: true }], next: 2 })
  answer = () => ({ type: "error", error: "STUDIO-PC is offline. Open it there to see this.", code: "refused" })
  await expect(h.source.output({ run: run.id, step: "e4" })).rejects.toMatchObject({ message: "STUDIO-PC is offline. Open it there to see this.", code: "refused" })
  answer = () => ({ type: "error", error: "That step is gone.", code: "not_found" })
  await expect(h.source.output({ run: run.id, step: "e4" })).rejects.toMatchObject({ message: "That step is gone.", code: "not_found" })
  h.drop()
  await expect(h.source.output({ run: run.id, step: "e4" })).rejects.toThrow("Remy is offline.")
})

it("shows a command as going on only while its run does", async () => {
  const h = await open()
  await h.connect()
  const id = await h.start("Fix the sum")
  const run = h.runOf(id)
  h.core.change((work) => work.moveRun(run.id, "running"))
  h.core.change(() => h.core.store.append(id, { type: "step", step: "e4", title: "Running npm test", state: "started", tool: "command", detail: "npm test", full: true }, run.id))
  h.source.open(id)
  await settle()
  expect((await h.source.commands(id))[0].going).toBeDefined()
  h.core.change((work) => work.moveRun(run.id, "stopped"))
  await settle()
  expect((await h.source.commands(id))[0].going).toBeUndefined()
})

it("shows and fetches no changes from where a task worked before, and those from where it works now once its runs are here", async () => {
  const h = await open()
  const { store } = h.core
  h.core.change(() => { for (const id of ["dev_a", "dev_b"]) store.add("runner", { id, name: id, kind: "mac", engines: ["codex"], parallel: 4, online: true }) })
  const work = (thread: string, runner: string, changed: boolean) => h.core.change((work) => {
    const { id } = store.all("run", { thread, state: ["queued"] }).at(0)!
    work.moveRun(id, "running")
    store.set("run", store.need("run", id), { runner })
    const now = store.need("thread", thread)
    if (now.workspace?.runner !== runner) store.set("thread", now, { workspace: { runner, id } })
    if (changed) store.add("result", { id: "res_" + id, kind: "diff", title: runner, full: true, run: id, thread })
    work.moveRun(id, "done")
    return id
  }).value
  const make = (text: string) => h.elsewhere({ op: "thread.create", text }).made!
  const again = (thread: string) => h.elsewhere({ op: "thread.send", thread, text: "Go on" })
  const moved = make("Fix the sum"), stayed = make("Fix the total")
  work(moved, "dev_a", true)
  again(moved)
  work(moved, "dev_b", false)
  work(stayed, "dev_a", false)
  again(stayed)
  const last = work(stayed, "dev_a", true)
  await settle()

  const diff = (id: string) => h.read().threads.find((t) => t.id === id)?.diff?.title
  const fetched = () => h.mac.sent.flatMap((m) => (m.type === "core.fetch" && "result" in m ? [m.result] : []))
  h.before((message) => { if (message.type === "core.get" && message.query.op === "list" && message.query.kind === "run") h.mac.deaf = true })
  await h.connect()
  h.mac.deaf = false
  expect([diff(moved), diff(stayed)]).toEqual([undefined, undefined])
  expect(await h.source.workspace(moved)).toEqual({})
  expect(await h.source.workspace(stayed)).toEqual({})
  expect(fetched()).toEqual([])

  h.before(() => {})
  h.drop()
  await h.connect()
  await vi.waitFor(() => expect(diff(stayed)).toBe("dev_a"))
  await h.source.workspace(stayed).catch(() => undefined)
  expect(diff(moved)).toBeUndefined()
  expect(await h.source.workspace(moved)).toEqual({})
  expect(fetched()).toEqual(["res_" + last])
})

it("counts a task that search brings in, and an imported one whatever time its own app gave it", async () => {
  const h = await open()
  const project = h.core.change((work) => work.createProject({ name: "Northstar" })).value.id
  const run = (thread: string, tokens: number) => h.core.change((work) => {
    const { id } = h.core.store.all("run", { thread }).at(0)!
    work.moveRun(id, "running")
    h.core.store.set("run", h.core.store.need("run", id), { usage: { input: tokens, output: 0 } })
    work.moveRun(id, "done")
  })
  const go = (thread: string, tokens: number) => { h.elsewhere({ op: "thread.send", thread, text: "Go on" }); run(thread, tokens) }
  const found = h.elsewhere({ op: "thread.create", text: "Check the old checklist", project }).made!
  run(found, 5)
  const ahead = Date.now() + 600_000
  const imported = h.elsewhere({ op: "thread.import", threads: [{ title: "From another app", source: { app: "other", id: "1" }, created_at: ahead, messages: [{ id: "m1", from: "me", text: "Hello", at: ahead }] }] }).imported_threads![0].thread
  h.elsewhere({ op: "thread.update", thread: imported, set: { project, archived: null } })
  go(imported, 10)
  for (let n = 0; n < 201; n++) h.elsewhere({ op: "thread.create", text: "Chat " + n })
  go(imported, 20)
  await settle()
  await h.connect()
  const spent = (id: string) => h.read().threads.find((t) => t.id === id)?.spent
  await vi.waitFor(() => expect(spent(imported)).toEqual({ tokens: 30, runs: 2, reported: 2, breakdown: { input: 30, output: 0 } }))
  expect(h.read().threads.map((t) => t.id)).not.toContain(found)
  await h.source.find("old checklist")
  await vi.waitFor(() => expect(spent(found)).toEqual({ tokens: 5, runs: 1, reported: 1, breakdown: { input: 5, output: 0 } }))
})

it("shows a pull request and how much changed from what the run made", async () => {
  const h = await open()
  await h.connect()
  const id = await h.start("Ship it")
  const made = (result: Partial<Result>) => h.core.change(() => h.core.store.add("result", { id: "res_" + result.kind, thread: id, run: h.runOf(id).id, ...result })).value
  made({ kind: "diff", title: "Changes", stats: { files: 2, added: 17, removed: 2 } })
  made({ kind: "pull_request", title: "Reconnect at once", url: "https://github.com/HunchoBarney/remy/pull/512", pull_request: { state: "open", checks: "failing" } })
  await vi.waitFor(() => expect(h.read().threads[0]).toMatchObject({ added: 17, removed: 2, pull: { number: 512, state: "open", checks: [{ state: "fail" }] } }))
  h.source.open(id)
  await vi.waitFor(() => expect(h.source.entries(id)).toBeDefined())
  h.core.change(() => {
    for (const result of h.core.store.all("result", { thread: id })) h.core.store.append(id, { type: "result", result: result.id }, result.run)
  })
  await vi.waitFor(() => expect(h.source.entries(id)?.find((entry) => entry.kind === "made")).toMatchObject({
    title: "Reconnect at once", url: "https://github.com/HunchoBarney/remy/pull/512",
    pull: { number: 512, state: "open", checks: [{ name: "Checks", state: "fail" }] }, stats: { files: 2, added: 17, removed: 2 },
  }))
})

it("asks to merge a pull request once, merges nothing by that, and shows what became of it in the task", async () => {
  const h = await open()
  await h.connect()
  const id = await h.start("Ship it"), first = h.runOf(id).id, url = "https://github.com/acme/notes-api/pull/7"
  h.core.change((work) => {
    const { store } = h.core
    work.moveRun(first, "running")
    work.moveRun(first, "done")
    store.add("runner", { id: "dev_mac", kind: "mac", name: "MacBook", engines: ["codex"], parallel: 2, online: true, merges: true })
    store.set("thread", store.need("thread", id), { workspace: { runner: "dev_mac", id: first } })
    store.add("result", { id: "res_pr", thread: id, run: first, kind: "pull_request", title: "Notes", url, pull_request: { state: "open" } })
    store.append(id, { type: "result", result: "res_pr" }, first)
  })
  const task = () => h.read().threads.find((t) => t.id === id)!
  const merges = () => h.core.store.all("run", { thread: id }).filter((r) => r.merge)
  await vi.waitFor(() => expect(task().merge).toEqual({ state: "ready" }))
  expect(merges()).toEqual([])

  // He pressed twice, the second time before the first showed.
  await Promise.all([h.store.run({ type: "pull.merge", thread: id, url }), h.store.run({ type: "pull.merge", thread: id, url })])
  expect(merges()).toHaveLength(1)
  await vi.waitFor(() => expect(h.source.read().threads.find((t) => t.id === id)?.merge).toEqual({ state: "asking" }))
  expect(h.core.store.need("result", "res_pr").pull_request).toEqual({ state: "open" })

  const [run] = merges()
  const asked = h.core.change((work) => { work.moveRun(run.id, "running"); return work.ask({ run: run.id, kind: "approval", title: "Merge pull request #7 into main?", yes: "Merge", details: [{ label: "Commit", value: "4be1c0d27f9a3e58b6d1409c7a2f8e35d06b91c4" }] }) }).value
  await vi.waitFor(() => expect(h.read().requests).toMatchObject([{ id: asked.id, kind: "merge", thread: id, yes: "Merge", facts: [{ label: "Commit" }] }]))
  await h.store.run({ type: "request.answer", request: asked.id, yes: true })
  h.core.change((work) => {
    h.core.store.set("result", h.core.store.need("result", "res_pr"), { pull_request: { state: "merged" } })
    work.moveRun(run.id, "done")
  })
  await vi.waitFor(() => expect(task()).toMatchObject({ state: "done", pull: { number: 7, state: "merged" } }))
  expect(task().merge).toBeUndefined()
  h.source.open(id)
  await vi.waitFor(() => expect(h.source.entries(id)?.find((entry) => entry.kind === "made")).toMatchObject({ pull: { number: 7, state: "merged" } }))
})

it("says why it couldn't ask to merge", async () => {
  const h = await open()
  await h.connect()
  const id = await h.start("Ship it")
  await h.store.run({ type: "pull.merge", thread: id, url: "https://github.com/acme/notes-api/pull/7" })
  expect(h.error).toHaveBeenCalledWith("Work is still going on in this task. Merge once it is done.")
  expect(h.core.store.all("run", { thread: id })).toHaveLength(1)
})

it("does not borrow diff stats from another run in the same conversation", async () => {
  const h = await open()
  await h.connect()
  const id = await h.start("Ship it")
  const run = h.runOf(id).id
  h.core.change(() => {
    h.core.store.add("result", { id: "res_other_diff", thread: id, run: "other-run", kind: "diff", title: "Changes", stats: { files: 9, added: 90, removed: 9 } })
    h.core.store.add("result", { id: "res_pr", thread: id, run, kind: "pull_request", title: "No diff here", url: "https://github.com/acme/notes-api/pull/13", pull_request: { state: "open" } })
    h.core.store.append(id, { type: "result", result: "res_other_diff" }, "other-run")
    h.core.store.append(id, { type: "result", result: "res_pr" }, run)
  })
  h.source.open(id)
  await vi.waitFor(() => expect(h.source.entries(id)?.find((entry) => entry.kind === "made")).toMatchObject({ title: "No diff here", pull: { number: 13 } }))
  expect(h.source.entries(id)?.find((entry) => entry.kind === "made")).not.toHaveProperty("stats")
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

it("tells the next home nothing of where his words went in the last one", async () => {
  const h = await open()
  await h.connect()
  const id = await h.start("Plan my trip")
  h.source.talk(id)
  await settle()
  const from = h.mac.sent.length
  h.push({ type: "snapshot.clear" })
  h.drop()
  await h.connect()
  expect(JSON.stringify(h.mac.sent.slice(from))).not.toContain(id)
})

it("tells the brain where his words go, and nothing until a window says so", async () => {
  const h = await open()
  await h.connect()
  const id = await h.start("Plan my trip")
  const close = h.source.open(id)
  await settle()
  const talks = () => h.mac.sent.flatMap((m) => (m.type === "core.watch" ? [m.talk] : []))
  expect(talks().every((talk) => talk === undefined)).toBe(true)
  h.source.talk(id)
  h.source.talk(id)
  await settle()
  expect(talks().filter((talk) => talk === id)).toHaveLength(2)
  h.source.talk({ kind: "area", id: "calendar", label: "Calendar" })
  expect(talks().at(-1)).toBeNull()
  h.source.talk({ kind: "mail", id: "m1", label: "Lease", account: "a" })
  expect(talks().at(-1)).toEqual({ kind: "mail", id: "m1", label: "Lease", account: "a" })
  h.source.talk(null)
  close()
  await settle()
  const before = talks().length
  h.drop()
  await h.connect()
  await settle()
  expect(talks(), "the brain kept it, and may have moved on to a conversation he just started").toHaveLength(before)
  h.drop()
  h.source.talk(id)
  expect(talks().slice(before), "the Mac keeps it for what he says meanwhile").toEqual([id])
  await h.connect()
  await settle()
  expect(talks().slice(before)).toEqual([id, id])
  h.drop()
  h.source.talk(null)
  h.source.talk(id)
  await h.connect()
  await settle()
  expect(talks().slice(before + 2), "back where he was, though the Mac may have sent the other").toEqual([null, id, id])
})

it("names each move, and says it again under the same name", async () => {
  const h = await open()
  const moves = () => h.mac.sent.flatMap((m) => (m.type === "core.watch" && m.talk !== undefined ? [m.aim] : []))
  await h.connect()
  h.source.talk(null)
  await settle()
  h.drop()
  h.source.talk(null)
  const [first, second] = moves()
  expect(first).toBeTruthy()
  expect(second).not.toBe(first)
  await h.connect()
  await settle()
  const id = await h.start("Plan my trip")
  h.source.open(id)
  await settle()
  expect(moves().length).toBeGreaterThan(3)
  expect(new Set(moves().slice(1)), "he hasn't moved since").toEqual(new Set([second]))
})

it("shows a code for a computer, keeps it while it is good, and makes another once a computer used it", async () => {
  vi.useFakeTimers({ toFake: ["Date"] })
  const h = await open()
  await h.connect()
  expect(h.read().adds).toBeUndefined()
  await h.connect([CORE, "runners"])
  expect(h.read()).toMatchObject({ adds: "now", computers: [] })
  const answer = (more: object) => h.push({ type: "runners.invite", id: h.mac.runners.at(-1)!.id, ...more })
  const first = Promise.all([h.source.invite(), h.source.invite()])
  expect(h.mac.runners, "one code however often he opens it").toHaveLength(1)
  answer({ code: "AAAA-BBBB-CCCC", expires: 1, command: "irm https://brain/pc | iex" })
  await first
  expect(h.read().invite).toMatchObject({ code: "AAAA-BBBB-CCCC", command: "irm https://brain/pc | iex", until: Date.now() + 600_000 })
  vi.advanceTimersByTime(300_000)
  await h.source.invite()
  expect(h.mac.runners).toHaveLength(1)
  h.drop()
  expect(h.read()).toMatchObject({ adds: "soon", invite: { code: "AAAA-BBBB-CCCC" } })
  await h.connect([CORE, "runners"])
  expect(h.read(), "a lost connection doesn't end a code").toMatchObject({ adds: "now", invite: { code: "AAAA-BBBB-CCCC" } })

  h.core.change(() => {
    h.core.store.add("runner", { id: "rnr_1", name: "KARANVIR-PC", kind: "pc", engines: ["codex"], parallel: 4, online: true })
    h.core.store.add("runner", { id: "dev_1", name: "His own PC", kind: "pc", engines: ["codex"], parallel: 4, online: true })
  })
  await vi.waitFor(() => expect(h.read()).toMatchObject({ joined: "rnr_1", computers: [{ id: "rnr_1", name: "KARANVIR-PC", kind: "pc", online: true, parallel: 4 }] }))
  expect(h.read().invite, "it was used").toBeUndefined()
  h.core.change(() => h.core.store.remove("runner", "rnr_1"))
  await vi.waitFor(() => expect(h.read().computers).toEqual([]))
  const second = h.source.invite()
  expect(h.mac.runners).toHaveLength(2)
  answer({ error: "rate_limited" })
  await expect(second).rejects.toThrow("Too many codes for now. Try again in an hour.")
  const third = h.source.invite()
  answer({ code: "DDDD-EEEE-FFFF", expires: 1, command: "irm https://brain/pc | iex" })
  await third
  expect(h.read().invite?.code).toBe("DDDD-EEEE-FFFF")
  vi.advanceTimersByTime(545_000)
  void h.source.invite().catch(() => {})
  expect(h.mac.runners).toHaveLength(4)
  answer({ code: "GGGG-HHHH-JJJJ", expires: 1, command: "irm https://brain/pc | iex" })
  await vi.waitFor(() => expect(h.read().invite?.code).toBe("GGGG-HHHH-JJJJ"))
  h.drop()
  h.core.change(() => h.core.store.add("runner", { id: "rnr_2", name: "DEN-PC", kind: "cloud", engines: [], parallel: 1, online: false }))
  await h.connect([CORE, "runners"])
  expect(h.read()).toMatchObject({ joined: "rnr_2", computers: [{ kind: "cloud" }] })
  expect(h.read().invite, "used while this Mac was away").toBeUndefined()

  const last = h.source.invite()
  answer({ code: "KKKK-LLLL-MMMM", expires: 1, command: "irm https://brain/pc | iex" })
  await last
  h.core.change(() => { h.core.store.add("runner", { id: "rnr_3", name: "X", kind: "pc", engines: [], parallel: 1, online: false }); h.core.store.remove("runner", "rnr_3") })
  await vi.waitFor(() => expect(h.read().invite, "used by one that was taken away at once").toBeUndefined())
  const late = h.source.invite()
  answer({ code: "RRRR-SSSS-TTTT", expires: 1, command: "irm https://brain/pc | iex" })
  await late
  h.drop()
  h.core.change(() => { for (let i = 0; i < 600; i++) h.core.store.add("runner", { id: "dev_" + i, name: "Mac", kind: "mac", engines: [], parallel: 1, online: false }) })
  await h.connect([CORE, "runners"])
  expect(h.read(), "away too long to know").toMatchObject({ adds: "now", invite: undefined })
  const next = h.source.invite(true)
  h.core.change(() => h.core.store.add("runner", { id: "rnr_4", name: "Y", kind: "pc", engines: [], parallel: 1, online: false }))
  await vi.waitFor(() => expect(h.read().joined, "it used the last code as the next was asked for").toBe("rnr_4"))
  answer({ error: "rate_limited" })
  await expect(next).rejects.toThrow()
  const more = h.source.invite()
  answer({ code: "SSSS-TTTT-UUUU", expires: 1, command: "irm https://brain/pc | iex" })
  await more
  const refused = h.source.invite(true)
  answer({ error: "rate_limited" })
  await expect(refused).rejects.toThrow()
  h.drop()
  h.core.change(() => h.core.store.add("runner", { id: "rnr_5", name: "Z", kind: "pc", engines: [], parallel: 1, online: false }))
  vi.advanceTimersByTime(700_000)
  await h.connect([CORE, "runners"])
  await vi.waitFor(() => expect(h.read().joined, "a refusal leaves the last code good").toBe("rnr_5"))
  h.core.change(() => h.core.store.add("runner", { id: "rnr_6", name: "W", kind: "pc", engines: [], parallel: 1, online: false }))
  await vi.waitFor(() => expect(h.read().computers.some((c) => c.id === "rnr_6")).toBe(true))
  expect(h.read().joined, "a code works once").toBe("rnr_5")
  const none = h.source.invite()
  answer({ code: "NNNN-PPPP-QQQQ", expires: 1 })
  await expect(none, "a code without its command is no use").rejects.toThrow("Couldn’t make a code. Try again.")
})

it("removes a computer once the brain says so, and never calls it done when the connection is lost", async () => {
  const h = await open()
  await h.connect([CORE, "runners"])
  h.core.change(() => h.core.store.add("runner", { id: "rnr_1", name: "PC", kind: "pc", engines: [], parallel: 1, online: false }))
  const lost = h.store.run({ type: "computer.remove", computer: "rnr_1" })
  expect(h.mac.runners).toMatchObject([{ type: "runners.remove", runner: "rnr_1" }])
  h.drop()
  expect(await lost).toBeUndefined()
  expect(h.error).toHaveBeenLastCalledWith("Remy didn’t confirm that. Check before you try again.")
  await h.connect([CORE, "runners"])
  const again = h.store.run({ type: "computer.remove", computer: "rnr_1" })
  h.push({ type: "ok", id: h.mac.runners.at(-1)!.id })
  expect(await again).toEqual({})
})

it("never writes over words another device changed, and removes an issue only once he leaves it removed", async () => {
  const h = await open()
  await h.connect()
  const issue = (await h.store.run({ type: "issue.create", title: "Fix reconect", patch: { body: "Seen Monday." } }))!.id!
  h.elsewhere({ op: "issue.update", issue, set: { priority: "high" } })
  await h.store.run({ type: "issue.update", issue, patch: { title: "Fix reconnect" }, was: { title: "Fix reconect" } })
  expect(h.core.store.need("issue", issue)).toMatchObject({ title: "Fix reconnect", priority: "high" })
  h.elsewhere({ op: "issue.update", issue, set: { body: "Seen Monday and today." } })
  await h.store.run({ type: "issue.update", issue, patch: { body: "Seen last week." }, was: { body: "Seen Monday." } })
  expect(h.core.store.body(issue)).toBe("Seen Monday and today.")
  expect(h.error).toHaveBeenCalledWith("That was changed somewhere else, so nothing was written over.")
  await vi.waitFor(() => expect(h.read().issues[0].body).toBe("Seen Monday and today."))

  let answer!: (back: boolean) => void
  const taken = h.store.run({ type: "issue.delete", issue, undone: new Promise<boolean>((resolve) => { answer = resolve }) })
  expect(h.read().issues).toEqual([])
  answer(true)
  await taken
  expect(h.read().issues).toHaveLength(1)
  await h.store.run({ type: "issue.delete", issue, undone: Promise.resolve(false) })
  expect(h.core.store.all("issue")).toEqual([])
  expect(h.read().issues).toEqual([])
})

it("keeps an issue someone added to before the Undo ran out, and starts nothing while his edit is on its way", async () => {
  const h = await coding()
  const issue = (await h.store.run({ type: "issue.create", title: "Fix it", patch: { body: "Old words.", project: h.project } }))!.id!
  let answer!: (back: boolean) => void
  const taken = h.store.run({ type: "issue.delete", issue, undone: new Promise<boolean>((resolve) => { answer = resolve }) })
  h.elsewhere({ op: "issue.comment", issue, text: "Wait, this one is real." })
  await settle()
  answer(false)
  await taken
  expect(h.core.store.need("issue", issue).title).toBe("Fix it")
  expect(h.said()).toEqual(["That changed since you opened it. Check it and try again."])

  h.hold()
  const saving = h.store.run({ type: "issue.update", issue, patch: { body: "New words." }, was: { body: "Old words." } })
  await h.store.run({ type: "issue.update", issue, patch: { assignee: "remy", state: "doing" } })
  await h.store.run({ type: "thread.start", text: "Fix it", agent: "remy", issue })
  const still = "Your edit to this issue is still being saved. Try again in a moment."
  expect(h.said().slice(1)).toEqual([still, still])
  expect(h.core.store.all("run")).toEqual([])
  h.release()
  await saving
  expect(h.core.store.body(issue)).toBe("New words.")
})

it("takes no follow-up on an issue while his edit to it is on its way, not even later", async () => {
  const h = await coding()
  const issue = (await h.store.run({ type: "issue.create", title: "Fix it", patch: { body: "Old words.", project: h.project } }))!.id!
  const thread = h.core.change((work) => work.createThread({ issue })).value.id
  await vi.waitFor(() => expect(h.read().threads.map((t) => t.id)).toContain(thread))

  h.hold()
  const saving = h.store.run({ type: "issue.update", issue, patch: { body: "New words." }, was: { body: "Old words." } })
  const followUp = h.store.run({ type: "thread.say", thread, text: "Go on." })
  await settle()
  expect(h.said()).toEqual(["Your edit to this issue is still being saved. Try again in a moment."])
  h.release()
  await Promise.all([saving, followUp])
  await settle()
  expect(h.core.store.all("run")).toEqual([])
})

it("says which bots can't code, and starts none of them on a project's issue", async () => {
  const h = await coding()
  const bot = h.elsewhere({ op: "agent.create", agent: { name: "Day planner", instructions: "Plan", tools: ["calendar", "tasks", "mail", "memory"] } }).made!
  await vi.waitFor(() => expect(h.read().agents.find((a) => a.id === bot)).toMatchObject({ no_code: true }))
  expect(h.read().agents.find((a) => a.id === "remy")?.no_code).toBeUndefined()
  const issue = (await h.store.run({ type: "issue.create", title: "Fix it", patch: { project: h.project } }))!.id!
  await h.store.run({ type: "issue.update", issue, patch: { assignee: bot, state: "doing" } })
  expect(h.said()).toEqual([`Day planner can’t write code, so it can’t take ${issue}. Give it to Remy or a coding bot.`])
  expect(h.core.store.all("run")).toEqual([])
  expect(h.core.store.need("issue", issue).state).toBe("todo")
  expect(h.core.store.need("issue", issue).assignee).toBeUndefined()
})

/** A bot on both devices, and a way to have the other one change it before this one has heard. */
async function sharedBot() {
  const h = await open()
  await h.connect()
  const { made } = h.elsewhere({ op: "agent.create", agent: { name: "Scout", instructions: "Watch prices." } })
  await settle()
  const bot = () => h.read().agents.find((a) => a.id === made)!
  return { ...h, id: made!, bot }
}

it("keeps a change another device made to the same bot while this one changes something else", async () => {
  const h = await sharedBot()
  h.before((message) => { if (message.type === "core.change") { h.before(() => {}); h.elsewhere({ op: "agent.update", agent: h.id, set: { instructions: "Watch flights." } }) } })
  await h.store.run({ type: "agent.update", agent: h.id, patch: { name: "Hawk" }, was: { name: "Scout" } })
  await settle()
  expect(h.bot()).toMatchObject({ name: "Hawk", instructions: "Watch flights." })
  expect(h.error).not.toHaveBeenCalled()
})

it("won't write over the same words another device changed meanwhile", async () => {
  const h = await sharedBot()
  h.before((message) => { if (message.type === "core.change") { h.before(() => {}); h.elsewhere({ op: "agent.update", agent: h.id, set: { instructions: "Watch flights." } }) } })
  expect(await h.store.run({ type: "agent.update", agent: h.id, patch: { instructions: "Watch trains." }, was: { instructions: "Watch prices." } })).toBeUndefined()
  await settle()
  expect(h.bot().instructions).toBe("Watch flights.")
  expect(h.error).toHaveBeenCalledWith("That was changed somewhere else, so nothing was written over.")
})

it("makes two changes pressed one after the other on this device", async () => {
  const h = await sharedBot()
  await Promise.all([true, false].map((paused) => h.store.run({ type: "agent.update", agent: h.id, patch: { paused } })))
  await settle()
  expect(h.bot().paused).toBeFalsy()
  expect(h.error).not.toHaveBeenCalled()
})

it("won't write over a schedule another device changed while his change waited its turn", async () => {
  const h = await sharedBot()
  const at = (minute: number) => ({ minute, time_zone: "UTC" })
  h.elsewhere({ op: "agent.update", agent: h.id, set: { schedule: at(480) } })
  await settle()
  h.hold()
  const saving = [{ paused: true }, { schedule: { ...at(480), days: [1] } }].map((patch) => h.store.run({ type: "agent.update", agent: h.id, patch }))
  h.elsewhere({ op: "agent.update", agent: h.id, set: { schedule: at(600) } })
  await settle()
  h.release()
  await Promise.all(saving)
  await settle()
  expect(h.bot().schedule).toEqual(at(600))
  expect(h.error).toHaveBeenCalledWith("That was changed somewhere else, so nothing was written over.")
})

it("takes each of his own changes on top of the one still on its way", async () => {
  const h = await sharedBot()
  const run = (patches: Partial<ReturnType<typeof h.bot>>[]) => Promise.all(patches.map((patch) => h.store.run({ type: "agent.update", agent: h.id, patch })))
  await run([{ paused: true }, { paused: false }, { paused: true }])
  await settle()
  await run([{ schedule: { time_zone: "UTC", minute: 480, days: [1] } }, { schedule: { days: [1], minute: 500, time_zone: "UTC" } }])
  await settle()
  expect(h.bot()).toMatchObject({ paused: true, schedule: { minute: 500, days: [1] } })
  expect(h.error).not.toHaveBeenCalled()
})

it("keeps a to-do with no time on its day when he travels, and a reminder at its moment", async () => {
  vi.stubEnv("TZ", "America/Los_Angeles")
  const h = await open()
  await h.connect([CORE, "core.reminders.v1"])
  const day = (month: number, date: number, ...time: number[]) => new Date(2027, month, date, ...(time.length ? time : [23, 59, 59]) as [number]).getTime()
  const { id } = (await h.store.run({ type: "issue.create", title: "Pay rent", patch: { due: day(2, 9) } }))!
  const shown = () => h.read().issues.find((i) => i.id === id)!
  const five = day(2, 9, 17)
  await h.store.run({ type: "issue.remind", issue: id!, at: five })
  await settle()
  expect(shown()).toMatchObject({ due: day(2, 9), remind_at: five })
  expect(h.core.store.need("issue", id!).due_day).toBe("2027-03-09")
  vi.stubEnv("TZ", "America/New_York")
  h.elsewhere({ op: "issue.update", issue: id, set: { priority: "high" } })
  await settle()
  expect(shown().due).toBe(day(2, 9))
  expect(new Date(shown().remind_at!).getHours()).toBe(20)
  await h.store.run({ type: "issue.update", issue: id!, patch: { due: day(2, 10, 9) } })
  await settle()
  expect(h.core.store.need("issue", id!)).toMatchObject({ due: day(2, 10, 9) })
  expect(h.core.store.need("issue", id!).due_day).toBeUndefined()
  await h.store.run({ type: "issue.update", issue: id!, patch: { due: undefined } })
  await settle()
  expect(shown().due).toBeUndefined()
})

it("doesn't write over a reminder that got another time elsewhere, and asks an older brain for none", async () => {
  const h = await open()
  await h.connect()
  const { id } = (await h.store.run({ type: "issue.create", title: "Pay rent", patch: { due: new Date(2027, 2, 9, 23, 59, 59).getTime() } }))!
  expect(h.core.store.need("issue", id!)).not.toHaveProperty("due_day")
  await h.store.run({ type: "issue.remind", issue: id!, at: 5 })
  expect(h.error).toHaveBeenLastCalledWith("Remy can’t remind you right now.")
  h.drop()
  await h.connect([CORE, "core.reminders.v1"])
  await h.store.run({ type: "issue.remind", issue: id!, at: 1000 })
  h.elsewhere({ op: "issue.remind", issue: id, at: 3000, was: 1000 })
  await h.store.run({ type: "issue.remind", issue: id!, at: 2000, was: 1000 })
  await settle()
  expect(h.core.store.need("issue", id!).remind_at).toBe(3000)
  expect(h.read().issues.find((i) => i.id === id)!.remind_at).toBe(3000)
})

it("runs a bot now once, and keeps a deleted one only to name it", async () => {
  const h = await sharedBot()
  const first = await h.store.run({ type: "agent.run", agent: h.id })
  const again = await h.store.run({ type: "agent.run", agent: h.id })
  await settle()
  expect(again?.id).toBe(first?.id)
  expect(h.core.store.all("run", { thread: first!.id })).toHaveLength(1)
  await h.store.run({ type: "agent.delete", agent: h.id })
  await settle()
  expect(h.read().agents.map((a) => a.id)).not.toContain(h.id)
  expect(h.read().gone).toMatchObject([{ id: h.id, name: "Scout", deleted: true }])
  expect(h.read().threads.find((t) => t.id === first!.id)).toMatchObject({ agent: h.id })
})

const PEOPLE = [CORE, "core.contacts"]
const contactsOf = (h: Awaited<ReturnType<typeof home>>) => h.core.store.all("contact")
const addDana = async (h: Awaited<ReturnType<typeof home>>) => (await h.store.run({ type: "contact.create", contact: { name: "Dana", company: "Acme", notes: "Met in May" }, key: crypto.randomUUID() }))!.id!
/** Presses while the brain's answers are lost, and waits until he is told so. */
const unheard = async <T>(h: Awaited<ReturnType<typeof home>>, press: () => Promise<T>) => {
  h.mac.deaf = true
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  const pressed = press()
  await vi.advanceTimersByTimeAsync(21_000)
  vi.useRealTimers()
  h.mac.deaf = false
  return pressed
}

it("shows the contacts he saved only where the brain keeps them", async () => {
  const h = await open()
  h.elsewhere({ op: "contact.create", contact: { name: "Dana" } })
  await h.connect()
  expect(h.read().contacts).toBeUndefined()
  h.drop()
  await h.connect(PEOPLE)
  expect(h.read().contacts).toMatchObject([{ name: "Dana" }])
})

it("adds a contact once when the first try got no answer, and says so when it is deleted since", async () => {
  const h = await open()
  await h.connect(PEOPLE)
  const create = { type: "contact.create", contact: { name: "Dana" }, key: crypto.randomUUID() } as const
  expect(await unheard(h, () => h.store.run(create))).toBeUndefined()
  expect(h.store.failure(create)).toBeUndefined()
  const [{ id }] = contactsOf(h)
  expect(await h.store.run(create)).toEqual({ id })
  expect(contactsOf(h)).toHaveLength(1)
  h.elsewhere({ op: "contact.delete", contact: id })
  await settle()
  const again = { ...create }
  expect(await h.store.run(again)).toBeUndefined()
  expect(h.store.failure(again)).toBe("refused")
  expect(contactsOf(h)).toHaveLength(0)
})

it("can still bring back a contact when the brain's word that it is deleted never came", async () => {
  const h = await open()
  await h.connect(PEOPLE)
  const id = await addDana(h)
  const answer = await unheard(h, () => h.store.run({ type: "contact.delete", contact: id }))
  expect(answer?.unconfirmed).toEqual([id])
  expect(contactsOf(h)).toHaveLength(0)
  await h.store.run(answer!.undo!)
  expect(contactsOf(h)).toMatchObject([{ id, name: "Dana", company: "Acme", notes: "Met in May" }])
})

it("keeps both when two devices change different fields of a contact, and writes over neither's same field", async () => {
  const h = await open()
  await h.connect(PEOPLE)
  const id = await addDana(h)
  h.hold()
  const mine = h.store.run({ type: "contact.update", contact: id, set: { company: "Bolt" }, was: { company: "Acme" } })
  h.elsewhere({ op: "contact.update", contact: id, set: { notes: "Moved to Oslo" } })
  h.release()
  expect(await mine).toBeDefined()
  expect(contactsOf(h)).toMatchObject([{ company: "Bolt", notes: "Moved to Oslo" }])
  h.elsewhere({ op: "contact.update", contact: id, set: { company: "Crane" } })
  await settle()
  expect(await h.store.run({ type: "contact.update", contact: id, set: { company: "Delta" }, was: { company: "Bolt" } })).toBeUndefined()
  expect(contactsOf(h)).toMatchObject([{ company: "Crane" }])
})

it("never takes back another device's change with his own, even when the answer to his came late", async () => {
  const h = await open()
  await h.connect(PEOPLE)
  const id = await addDana(h)
  h.mac.deaf = true
  const mine = h.store.run({ type: "contact.update", contact: id, set: { company: "Bolt" }, was: { company: "Acme" } })
  await settle()
  h.drop()
  h.elsewhere({ op: "contact.update", contact: id, set: { company: "Crane" } })
  await h.connect(PEOPLE)
  const { undo } = (await mine)!
  expect(await h.store.run(undo!)).toBeUndefined()
  expect(contactsOf(h)).toMatchObject([{ company: "Crane" }])
})

const DELETES = [CORE, "core.delete"]
it("renames a plan, and deletes it with its chats once he leaves it deleted", async () => {
  const h = await planned()
  await h.connect([CORE, "plan.start", "core.delete"])
  const id = await h.ready()
  await vi.waitFor(() => expect(h.shown(id).state).toBe("ready"))
  await h.store.run({ type: "stop", thread: h.saved(id).thread })
  await h.store.run({ type: "plan.rename", plan: id, title: "Launch day", was: "Launch it" })
  expect(h.saved(id).title).toBe("Launch day")
  const remove = (undone: boolean) => h.store.run({ type: "plan.delete", plan: id, everything: true, undone: Promise.resolve(undone) })
  await remove(true)
  expect(h.core.store.all("plan")).toHaveLength(1)
  await settle()
  const gone = remove(false)
  expect([h.read().plans, h.read().threads]).toEqual([[], []])
  await gone
  expect([h.core.store.all("plan"), h.core.store.all("thread")]).toEqual([[], []])
  await remove(false)
  expect(h.error.mock.calls).toEqual([])
})

it("doesn't send a goal's delete again to a brain that can't do it", async () => {
  const h = await planned()
  await h.connect([CORE, "plan.start", "core.delete"])
  const id = await h.ready()
  await h.store.run({ type: "stop", thread: h.saved(id).thread })
  h.mac.deaf = true
  const gone = [h.store.run({ type: "plan.delete", plan: id, everything: true }), h.store.run({ type: "plan.rename", plan: id, title: "Launch day", was: "Launch it" })]
  await settle()
  h.drop()
  h.mac.sent.length = 0
  await h.connect([CORE, "plan.start"])
  await Promise.all(gone)
  expect(h.mac.sent.filter((message) => message.type === "core.change")).toEqual([])
})

it("offers to delete only where the brain can, and takes a chat's helpers along once he leaves it deleted", async () => {
  const h = await open()
  await h.connect()
  expect(h.read().deletes).toBe(false)
  h.drop()
  await h.connect(DELETES)
  expect(h.read().deletes).toBe(true)
  const thread = await h.start("Plan the trip")
  const helper = h.core.change((work) => work.createThread({ title: "Find flights", parent: thread })).value.id
  await h.store.run({ type: "stop", thread })
  await settle()
  let answer!: (back: boolean) => void
  const remove = () => h.store.run({ type: "thread.delete", thread, undone: new Promise<boolean>((resolve) => { answer = resolve }) })
  let taken = remove()
  expect(h.read().threads).toEqual([])
  answer(true)
  await taken
  expect(h.read().threads.map((t) => t.id).sort()).toEqual([thread, helper].sort())
  taken = remove()
  answer(false)
  await taken
  expect(h.core.store.all("thread")).toEqual([])
  expect(h.error.mock.calls.map(([why]) => why)).toEqual([])
})

it("brings a chat back when it can't be deleted after all", async () => {
  const h = await open()
  await h.connect(DELETES)
  const thread = await h.start("Plan the trip")
  await h.store.run({ type: "thread.delete", thread, undone: Promise.resolve(false) })
  expect(h.read().threads).toHaveLength(1)
  await h.store.run({ type: "stop", thread })
  h.drop()
  await h.store.run({ type: "thread.delete", thread, undone: Promise.resolve(false) })
  expect(h.read().threads).toHaveLength(1)
  expect(h.error.mock.calls.map(([why]) => why)).toEqual(["Stop its work before deleting this thread.", expect.stringMatching(/offline/i)])
  await h.connect(DELETES)
  expect(h.core.store.all("thread")).toHaveLength(1)
})

it("writes a name only over the one he saw, and over anything else that changed", async () => {
  const h = await open()
  await h.connect(DELETES)
  const thread = await h.start("Plan the trip")
  const project = h.elsewhere({ op: "project.create", project: { name: "Remy", prefix: "REM", repos: [] } }).made!
  await settle()
  const { title } = h.read().threads[0]
  h.elsewhere({ op: "thread.update", thread, set: { pinned: true } })
  await h.store.run({ type: "thread.rename", thread, title: "Lisbon", was: title })
  h.elsewhere({ op: "project.update", project, set: { name: "Remy app" } })
  await h.store.run({ type: "project.rename", project, name: "Mine", was: "Remy" })
  expect([h.core.store.need("thread", thread), h.core.store.need("project", project)]).toMatchObject([{ title: "Lisbon", pinned: true }, { name: "Remy app" }])
  expect(h.error.mock.calls.map(([why]) => why)).toEqual(["That was changed somewhere else, so nothing was written over."])
  await settle()
  await h.store.run({ type: "project.rename", project, name: "Mine", was: "Remy app" })
  expect(h.core.store.need("project", project).name).toBe("Mine")
  await h.store.run({ type: "stop", thread })
  h.elsewhere({ op: "thread.update", thread, set: { project } })
  await h.store.run({ type: "project.delete", project })
  await settle()
  expect([h.read().projects, h.read().threads, h.core.store.all("thread")]).toEqual([[], [], []])
})

it("shows what he said and answered elsewhere when he opens a conversation he left, also offline", async () => {
  const h = await open()
  await h.connect()
  const id = await h.start("Fix the login"), run = h.runOf(id)
  h.core.change((work) => work.moveRun(run.id, "running"))
  const leave = h.source.open(id)
  let ask!: Request
  h.core.change((work) => { ask = work.ask({ kind: "approval", title: "Publish it", thread: id, run: run.id } as Request) })
  await vi.waitFor(() => expect(said(h.source.entries(id))).toEqual(["Fix the login", "request"]))
  leave()
  await h.store.run({ type: "request.answer", request: ask.id, yes: true })
  await h.store.run({ type: "thread.say", thread: id, text: "Use the new form" })
  h.drop()
  h.source.open(id)
  expect(said(h.source.entries(id))).toEqual(["Fix the login", "request", "You said yes: Publish it", "Use the new form"])
})

it("keeps the words when a run ends in a frame that shows a line before it was lost", async () => {
  const h = await open()
  await h.connect()
  const id = await h.start("Fix the login"), run = h.runOf(id)
  h.core.change((work) => work.moveRun(run.id, "running"))
  h.source.open(id)
  h.core.live({ log: id, run: run.id, from: 0, text: "It’s in " })
  await vi.waitFor(() => expect(said(h.source.entries(id))).toEqual(["Fix the login", "It’s in "]))
  h.mac.online = false
  h.core.change((work) => work.say(id, "Thanks", "me"))
  await settle()
  h.mac.online = true
  const seen: ReturnType<typeof said>[] = []
  h.source.subscribe(() => { seen.push(said(h.source.entries(id))) })
  h.hold()
  h.core.change((work) => { work.say(id, "It’s in the form.", "agent", run); work.moveRun(run.id, "done") })
  await settle()
  h.release()
  await vi.waitFor(() => expect(said(h.source.entries(id))).toEqual(["Fix the login", "Thanks", "It’s in the form."]))
  expect(seen.filter((lines) => !lines!.some((line) => line!.startsWith("It’s in ")))).toEqual([])
})

const FILES = "core.files.v1"
const upload = (h: Awaited<ReturnType<typeof open>>, name: string, data: BlobPart, type = "text/plain") => h.client.files.add(new File([data], name, { type }))
const parts = (h: Awaited<ReturnType<typeof open>>) => h.mac.sent.flatMap((m) => (m.type === "core.change" && m.command.op === "file.put" ? [m.command.at] : []))
/** Every byte different enough that a part out of place shows. */
const big = (size: number) => Uint8Array.from({ length: size }, (_, i) => [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a][i] ?? (i * 31 + (i >> 9)) % 251)

it("sends his files before the message that has them, shows them on it, and reads back every byte", async () => {
  const h = await open()
  await h.connect([CORE, FILES])
  const data = big(1_200_000), file = await upload(h, "Photo.png", data, "image/png")
  const id = await h.start("", { files: [file] })
  expect(parts(h)).toEqual([0, 491_520, 983_040])
  h.source.open(id)
  await vi.waitFor(() => expect(h.source.entries(id)).toMatchObject([{ kind: "you", text: "", files: [{ id: file.id, name: "Photo.png", size: 1_200_000 }] }]))
  const window = new CoreSource((h.client as unknown as { bridge: ConstructorParameters<typeof CoreSource>[0] }).bridge, h.client), stop = window.start()
  await vi.waitFor(() => expect(window.read().threads).toHaveLength(1))
  expect(new Uint8Array(await (await window.file(file)).arrayBuffer())).toEqual(data)
  stop()
})

it("goes on with a file from where the connection dropped, and sends the message once", async () => {
  const h = await open()
  await h.connect([CORE, FILES])
  const file = await upload(h, "Photo.png", big(1_200_000), "image/png")
  h.before((message) => { if (message.type === "core.change" && message.command.op === "file.put" && message.command.at) { h.before(() => {}); h.mac.deaf = true } })
  const going = h.start("Look at this", { files: [file] })
  await vi.waitFor(() => expect(parts(h)).toEqual([0, 491_520]))
  h.drop()
  await h.connect([CORE, FILES])
  const id = await going
  expect(parts(h)).toEqual([0, 491_520, 491_520, 983_040])
  expect([h.core.store.all("thread").map((t) => t.id), h.core.store.all("file")]).toMatchObject([[id], [{ name: "Photo.png", size: 1_200_000, parent: id }]])
})

it("sends nothing when a file doesn't get through, and still has it to send again", async () => {
  const h = await open()
  await h.connect([CORE, FILES])
  const file = await upload(h, "notes.txt", "Ship it")
  h.drop()
  expect(await h.store.run({ type: "thread.start", text: "Read this", agent: "remy", files: [file] })).toBeUndefined()
  await h.connect([CORE, FILES])
  h.client.files.drop([file.id])
  expect(await h.store.run({ type: "thread.start", text: "Read this", agent: "remy", files: [file] })).toBeUndefined()
  expect(h.error.mock.calls.map(([why]) => why)).toEqual(["Remy is offline. Nothing was sent.", "notes.txt isn’t on this Mac any more. Add it again."])
  expect(h.core.store.all("thread")).toEqual([])
})

it("removes a file here and there, and says on its message that he did", async () => {
  const h = await open()
  await h.connect([CORE, FILES])
  const file = await upload(h, "notes.txt", "Ship it"), id = await h.start("Read this", { files: [file] })
  h.source.open(id)
  await settle()
  await h.store.run({ type: "file.delete", file: file.id })
  await vi.waitFor(() => expect(h.source.entries(id)).toMatchObject([{ kind: "you", text: "Read this", removed: 1 }]))
  expect(h.source.entries(id)![0]).not.toHaveProperty("files")
  await expect(h.source.file(file)).rejects.toThrow()
  expect(h.core.store.all("file")).toEqual([])
})

it("drops an unconfirmed attachment notice with its home, even if the old update repeats", async () => {
  const h = await open()
  await h.connect([CORE, FILES])
  const file = await upload(h, "guide.txt", "Sample"), id = await h.start("Review", { files: [file] })
  h.source.open(id)
  await vi.waitFor(() => expect(h.source.entries(id)?.length).toBe(1))
  const { revision, changes } = h.elsewhere({ op: "file.delete", file: file.id })
  const update = { type: "core.changed", revision: revision + 1, changes, events: [], removals: { [id]: [1] } }
  h.push(update)
  expect(h.source.entries(id)?.[0]).toHaveProperty("removing", true)
  h.push({ type: "snapshot.clear" })
  h.push(update)
  expect(h.source.entries(id)).toBeUndefined()
})

it("doesn't say that he removed a file when all that is gone is this window's copy of what changed", async () => {
  const h = await open()
  await h.connect([CORE, FILES])
  const file = await upload(h, "notes.txt", "Ship it"), id = await h.start("Read this", { files: [file] })
  h.source.open(id)
  const his = { kind: "you", files: [{ id: file.id, name: "notes.txt" }] }
  await vi.waitFor(() => expect(h.source.entries(id)).toMatchObject([his]))
  h.drop()
  h.core.change((work) => { for (let i = 0; i < 501; i++) work.createIssue({ title: "Issue " + i }) })
  await h.connect([CORE, FILES])
  await vi.waitFor(() => expect(h.source.entries(id)).toMatchObject([his]))
  expect(h.source.entries(id)![0]).not.toHaveProperty("removed")

  // The link drops again before the conversation is read again.
  h.drop()
  h.core.change((work) => { for (let i = 0; i < 501; i++) work.createIssue({ title: "More " + i }) })
  h.before((message) => { if (message.type === "core.get" && message.query.op === "read") h.mac.deaf = true })
  await h.connect([CORE, FILES])
  await vi.waitFor(() => expect(h.mac.deaf).toBe(true))
  h.before(() => {})
  h.drop()
  await h.connect([CORE, FILES])
  await vi.waitFor(() => expect(h.source.entries(id)).toMatchObject([his]))
  expect(h.source.entries(id)![0]).not.toHaveProperty("removed")
})

it("leaves no copy of the files of a held message he takes back", async () => {
  const h = await open()
  await h.connect([CORE, FILES])
  const id = await h.start("Fix it"), run = h.runOf(id)
  h.core.change((work) => work.moveRun(run.id, "running"))
  const file = await upload(h, "notes.txt", "Ship it")
  await h.store.run({ type: "thread.say", thread: id, text: "Then read this", held: true, files: [file] })
  const later = h.core.store.all("run", { thread: id }).find((r) => r.id !== run.id)!
  expect(later.state).toBe("queued")
  await h.store.run({ type: "thread.unsay", thread: id, run: later.id, files: [file.id] })
  expect([h.core.store.need("run", later.id).state, h.core.store.all("file")]).toEqual(["stopped", []])
})

it("shows a plan's files, and sends which task gets which", async () => {
  const h = await open()
  await h.connect([CORE, FILES, "plan.start"])
  const project = h.elsewhere({ op: "project.create", project: { name: "Remy", prefix: "REM", repos: [] } }).made!
  await settle()
  const file = await upload(h, "notes.txt", "Ship it")
  const { id } = (await h.store.run({ type: "plan.create", project, goal: "Launch it", files: [file], key: crypto.randomUUID() }))!
  h.core.change((work) => work.plans.drafted(id!, [{ id: "a", title: "Read it", text: "Read it", agent: "remy", runner: "brain", after: [] }]))
  await vi.waitFor(() => expect(h.read().plans![0]).toMatchObject({ state: "ready", files: [{ id: file.id, name: "notes.txt", text: true }] }))
  const was = h.read().plans![0].pieces
  await h.store.run({ type: "plan.update", plan: id!, was, pieces: [{ ...was[0], files: [file.id] }] })
  expect(h.core.store.need("plan", id!).pieces[0].files).toEqual([file.id])
})

it("never resends a picked Stop after a lost reply or guesses that an ended run confirmed", async () => {
  const h = await open()
  const features = [CORE, "run.stop.picked"]
  await h.connect(features)
  const project = h.core.change((work) => work.createProject({ name: "Northstar" })).value.id
  const threads = [await h.start("Write", { project }), await h.start("Read", { project })]
  const ids = threads.map((thread) => h.runOf(thread).id)
  h.core.change((work) => {
    for (const thread of threads) {
      work.dispatch(h.runOf(thread))
      work.moveRun(h.runOf(thread).id, "running")
    }
  })
  await vi.waitFor(() => expect(h.read().workers?.filter((one) => !one.queued)).toHaveLength(2))
  const scope = h.read().workers!.map(({ id, revision }) => ({ id, revision, picked: true as const }))
  const stop = () => h.store.run({ type: "stop.picked", project, scope })
  const presses = () => h.mac.sent.filter((m) => m.type === "core.change" && m.command.op === "run.stop")
  h.hold()
  const lost = stop()
  h.take()
  h.drop()
  h.release()
  expect(await lost).toBeUndefined()
  expect(await stop()).toEqual({ unreached: true })
  await h.connect([CORE])
  expect(h.read().workers).toBeUndefined()
  expect(await stop()).toEqual({ unreached: true })
  h.drop()
  await h.connect(features)
  expect(presses()).toHaveLength(1)
  const pending = stop()
  await vi.waitFor(() => expect(h.runOf(threads[0]).stopping).toBe(true))
  h.core.change((work) => {
    work.moveRun(ids[0], "stopped")
    work.moveRun(ids[1], "done")
  })
  expect(await pending).toEqual({ unconfirmed: [ids[1]] })
  expect(presses()).toHaveLength(2)
})
