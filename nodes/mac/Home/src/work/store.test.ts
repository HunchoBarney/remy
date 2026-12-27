import { expect, it, vi } from "vitest"
import { Words, WORDS_KEY } from "@/bridge/words"
import { sendDraft } from "@/lib/draft"
import { lineAt } from "@/lib/line"
import { emptyWork, type Agent, type Answer, type Command, type Issue, type Request, type Work } from "./model"
import { WorkStore, type WorkSource } from "./store"

const issue: Issue = { id: "i1", key: "REM-1", title: "One", state: "todo", priority: 0, labels: [], threads: [], at: 0 }
const request: Request = { id: "r1", agent: "patch", kind: "merge", title: "Merge", yes: "Merge", at: 0 }

function setup() {
  let work: Work = { ...emptyWork, issues: [issue], requests: [request] }
  const listeners = new Set<() => void>()
  const waiting: { command: Command; done: (a: Answer) => void; fail: (e: Error) => void }[] = []
  const source: WorkSource = {
    read: () => work, subscribe: (l) => { listeners.add(l); return () => { listeners.delete(l) } },
    run: (command) => new Promise((done, fail) => waiting.push({ command, done, fail })),
    entries: () => undefined, open: () => () => {}, workspace: async () => ({}),
  }
  const error = vi.fn()
  const words = new Words()
  const store = new WorkStore(source, error, undefined, () => words)
  return { store, words, waiting, error, push: (next: Partial<Work>) => { work = { ...work, ...next }; listeners.forEach((l) => l()) } }
}

it("shows a change at once and keeps it while other updates arrive", async () => {
  const { store, waiting, push } = setup()
  store.subscribe(() => {})
  const sent = store.run({ type: "issue.update", issue: "i1", patch: { state: "doing" } })
  expect(store.read().issues[0].state).toBe("doing")
  push({ issues: [{ ...issue, title: "Renamed elsewhere" }] })
  expect(store.read().issues[0]).toMatchObject({ title: "Renamed elsewhere", state: "doing" })
  push({ issues: [{ ...issue, state: "doing" }] })
  waiting[0].done({})
  await sent
  expect(store.read().issues[0].state).toBe("doing")
})

it("puts a request back and says why when the answer didn't go through", async () => {
  const { store, waiting, error } = setup()
  const sent = store.run({ type: "request.answer", request: "r1", yes: true })
  expect(store.read().requests).toEqual([])
  waiting[0].fail(new Error("Remy is offline. Nothing was sent."))
  expect(await sent).toBeUndefined()
  expect(store.read().requests).toEqual([request])
  expect(error).toHaveBeenCalledWith("Remy is offline. Nothing was sent.")
})

it("lets a later change win over an earlier one that is still unanswered", async () => {
  const { store, waiting, push } = setup()
  store.subscribe(() => {})
  void store.run({ type: "issue.update", issue: "i1", patch: { priority: 1, state: "doing" } })
  const later = store.run({ type: "issue.update", issue: "i1", patch: { priority: 4 } })
  push({ issues: [{ ...issue, priority: 4 }] })
  waiting[1].done({})
  await later
  expect(store.read().issues[0]).toMatchObject({ priority: 4, state: "doing" })
})

it("takes back only the change that failed", async () => {
  const { store, waiting } = setup()
  const first = store.run({ type: "issue.update", issue: "i1", patch: { priority: 4 } })
  void store.run({ type: "issue.update", issue: "i1", patch: { assignee: "patch" } })
  waiting[0].fail(new Error("no"))
  await first
  expect(store.read().issues[0]).toMatchObject({ priority: 0, assignee: "patch" })
})

const email: Request = { id: "m1", agent: "juno", kind: "send", title: "Reply to Mike", yes: "Send", at: 0, facts: [{ label: "To", value: "mike@b.example" }, { label: "Message", value: "Hello" }], mail: { edit: "Message" } }

it("keeps the words he changed on an email through updates and a failed send, and drops them once they went", async () => {
  const { store, waiting, push } = setup()
  store.subscribe(() => {})
  push({ requests: [email, request] })
  store.edit(email, "Hello Mike")
  push({ issues: [] })
  expect(store.read().requests.map((r) => r.edited)).toEqual(["Hello Mike", undefined])
  const first = store.run({ type: "request.answer", request: "m1", yes: true, text: "Hello Mike" })
  expect(store.read().requests.map((r) => r.id)).toEqual(["r1"])
  waiting[0].fail(new Error("Remy is offline. Nothing was sent."))
  await first
  expect(store.read().requests[0]).toMatchObject({ id: "m1", edited: "Hello Mike" })
  const second = store.run({ type: "request.answer", request: "m1", yes: true, text: "Hello Mike" })
  push({ requests: [request], closed: [{ ...email, closed: "Approved", facts: [email.facts![0], { label: "Message", value: "Hello Mike" }] }] })
  waiting[1].done({})
  await second
  expect(store.read().requests.map((r) => r.id)).toEqual(["r1"])
})

it("keeps the words he changed on an email he turns down, until he drops them", async () => {
  const { store, waiting, push } = setup()
  store.subscribe(() => {})
  push({ requests: [email] })
  store.edit(email, "Hello Mike")
  const no = store.run({ type: "request.answer", request: "m1", yes: false })
  push({ requests: [], closed: [{ ...email, closed: "You said no" }] })
  waiting[0].done({})
  await no
  expect(store.read().requests).toMatchObject([{ id: "m1", edited: "Hello Mike", closed: "You said no" }])
  store.edit(store.read().requests[0])
  expect(store.read().requests).toEqual([])
})

it("shows an email he approved that wasn't sent, with its words, until he drops it or answers the next one", async () => {
  const { store, waiting, push } = setup()
  store.subscribe(() => {})
  const about = { kind: "mail" as const, id: "18t", label: "Friday?" }
  const asked: Request = { ...email, thread: "t1", mail: { edit: "Message", about } }
  const why = "Mike wrote after you were asked, so nothing was sent"
  const held: Request = { ...asked, closed: why, unsent: true, facts: [email.facts![0], { label: "Message", value: "Hello Mike" }] }
  push({ requests: [asked] })
  store.edit(asked, "Hello Mike")
  const sent = store.run({ type: "request.answer", request: "m1", yes: true, text: "Hello Mike" })
  push({ requests: [], closed: [held] })
  waiting[0].done({})
  await sent
  expect(store.read().requests).toMatchObject([{ id: "m1", edited: "Hello Mike", closed: why }])
  const next: Request = { ...asked, id: "m2", at: 1 }
  push({ requests: [next] })
  expect(store.read().requests.map((r) => [r.id, r.before])).toEqual([["m2", undefined], ["m1", undefined]])
  push({ requests: [{ ...next, facts: held.facts }] })
  expect(store.read().requests.map((r) => [r.id, r.before])).toEqual([["m2", why]])
  expect(store.read().requests[0].replaces).toBe("m1")
  push({ requests: [{ ...next, id: "m3", at: 2, facts: held.facts }, { ...next, facts: held.facts }] })
  expect(store.read().requests.map((r) => [r.id, r.before, r.replaces])).toEqual([["m3", why, undefined], ["m2", why, "m1"]])
  push({ requests: [], closed: [held, { ...next, closed: "No longer needed", lapsed: true }] })
  expect(store.read().requests.map((r) => [r.id, r.edited])).toEqual([["m1", "Hello Mike"]])
  push({ requests: [], closed: [held, { ...next, closed: "Approved" }] })
  expect(store.read().requests).toEqual([])
  const loose = { edit: "Message" }
  push({ requests: [], closed: [{ ...held, mail: loose }, { ...next, mail: loose, closed: "Approved" }] })
  expect(store.read().requests.map((r) => r.id)).toEqual(["m1"])
  push({ requests: [], closed: [held] })
  store.edit(store.read().requests[0])
  expect(store.read().requests).toEqual([])
})

it("keeps his unsent words when an email stops waiting, until he drops them", () => {
  const { store, push } = setup()
  store.subscribe(() => {})
  push({ requests: [email] })
  store.edit(email, "Hello Mike")
  push({ requests: [], closed: [{ ...email, closed: "You said no" }] })
  expect(store.read().requests).toMatchObject([{ id: "m1", edited: "Hello Mike", closed: "You said no" }])
  store.edit(store.read().requests[0])
  expect(store.read().requests).toEqual([])
  push({ requests: [email], closed: [] })
  store.edit(email, "Hello Mike")
  store.edit(email, "Hello")
  expect(store.read().requests[0].edited).toBeUndefined()
  push({ requests: [] })
  expect(store.read().requests).toEqual([])
  push({ requests: [email] })
  store.edit(email, "Hello Mike")
  push({ requests: [], loading: true })
  expect(store.read().requests).toEqual([])
  push({ requests: [email], loading: undefined })
  expect(store.read().requests[0].edited).toBeUndefined()
})

const draft = (text: string, was: string) => ({ text, was })
const bot: Agent = { id: "patch", name: "Patch", face: 1, kind: "code", role: "Fixes", instructions: "Fix things" } as Agent
const start: Command = { type: "issue.update", issue: "i1", patch: { assignee: "patch", state: "doing" } }

it("saves the words he hasn't saved on an issue before the work on it starts", async () => {
  const { store, words, waiting, error, push } = setup()
  words.set("issue:i1:title", draft("One, on every screen", "One"))
  words.set("issue:i1:body", draft("Don’t touch the sign-in.", ""))
  words.set("line:comment:i1", { all: [{ text: "Ask me first" }], going: [] })
  const sent = store.run(start)
  // The press shows at once, and nothing has started.
  expect(store.read().issues[0]).toMatchObject({ assignee: "patch", state: "doing" })
  expect(waiting.map(({ command }) => command)).toMatchObject([
    { type: "issue.update", issue: "i1", patch: { title: "One, on every screen", body: "Don’t touch the sign-in." }, was: { title: "One", body: "" } },
  ])
  push({ issues: [{ ...issue, title: "One, on every screen", body: "Don’t touch the sign-in." }] })
  waiting[0].done({})
  await new Promise((done) => setTimeout(done))
  // A comment changes the issue too, so it waits for the rest to be saved.
  expect(waiting).toHaveLength(2)
  expect(waiting[1].command).toMatchObject({ type: "issue.comment", issue: "i1", text: "Ask me first" })
  waiting[1].done({})
  await vi.waitFor(() => expect(waiting).toHaveLength(3))
  expect(waiting[2].command).toMatchObject(start)
  waiting[2].done({ id: "t1" })
  expect(await sent).toEqual({ id: "t1" })
  expect(error).not.toHaveBeenCalled()
  expect(["issue:i1:title", "issue:i1:body", "line:comment:i1"].map((place) => words.get(place))).toEqual([undefined, undefined, undefined])
})

it.each(["issue:i1:body", "line:comment:i1"])("starts nothing when his words at %s can't be saved, says why and keeps them", async (place) => {
  const { store, words, waiting, error } = setup()
  words.set(place, place.startsWith("line:") ? { all: [{ text: "Only the 503 page" }], going: [] } : draft("Only the 503 page", ""))
  const sent = store.run(start)
  await vi.waitFor(() => expect(waiting).toHaveLength(1))
  waiting[0].fail(new Error("Remy is offline."))
  expect(await sent).toBeUndefined()
  expect(waiting).toHaveLength(1)
  expect(store.read().issues[0].state).toBe("todo")
  expect(error.mock.calls).toEqual([["Nothing started, because what you wrote isn’t saved yet. Remy is offline."]])
  expect(JSON.stringify(words.get(place))).toContain("Only the 503 page")
})

it("keeps his comment in its box when the description before it can't be saved", async () => {
  const { store, words, waiting, error } = setup()
  words.set("issue:i1:body", draft("Only the 503 page", ""))
  words.set("line:comment:i1", { all: [{ text: "Ask me first" }], going: [] })
  const sent = store.run(start)
  waiting[0].fail(new Error("Remy is offline."))
  expect(await sent).toBeUndefined()
  expect(waiting).toHaveLength(1)
  expect(error).toHaveBeenCalledTimes(1)
  expect([words.get<{ text: string }>("issue:i1:body")?.text, lineAt(words, "comment:i1").read()]).toEqual(["Only the 503 page", "Ask me first"])
})

it.each<[string, Command, Partial<Issue> | undefined]>([
  ["he gives it back to himself", { type: "issue.update", issue: "i1", patch: { assignee: "me", state: "todo" } }, { assignee: "me", state: "todo" }],
  ["he cancels it", { type: "issue.update", issue: "i1", patch: { state: "canceled" } }, { state: "canceled" }],
  ["he presses Stop", { type: "stop" }, { state: "todo" }],
  ["he deletes it", { type: "issue.delete", issue: "i1" }, undefined],
])("never starts work when %s while his words are being saved", async (_, then, shown) => {
  const { store, words, waiting, error } = setup()
  words.set("issue:i1:body", draft("Only the 503 page", ""))
  const sent = store.run(start)
  void store.run(then)
  if (shown) expect(store.read().issues[0]).toMatchObject(shown)
  waiting[0].done({})
  expect(await sent).toBeUndefined()
  expect(waiting.map(({ command }) => command)).toMatchObject([{ patch: { body: "Only the 503 page" } }, then])
  expect(error).not.toHaveBeenCalled()
})

it("still starts when he changes something else on it while his words are being saved", async () => {
  const { store, words, waiting } = setup()
  words.set("issue:i1:body", draft("Only the 503 page", ""))
  void store.run(start)
  void store.run({ type: "issue.update", issue: "i1", patch: { priority: 1 } })
  waiting[0].done({})
  await vi.waitFor(() => expect(waiting).toHaveLength(3))
  expect(waiting[2].command).toMatchObject(start)
})

it("starts nothing while his words and someone else's differ", async () => {
  const { store, words, waiting, error, push } = setup()
  push({ issues: [{ ...issue, body: "Theirs" }] })
  words.set("issue:i1:body", draft("Mine", ""))
  expect(await store.run(start)).toBeUndefined()
  expect(waiting).toEqual([])
  expect(error).toHaveBeenCalledWith("Nothing started, because what you wrote isn’t saved yet. REM-1 was changed somewhere else too. Open it and choose which to keep.")
})

it("waits for a save already on its way, and starts once however often he presses", async () => {
  const { store, words, waiting } = setup()
  let saved!: (taken: boolean) => void
  sendDraft(words, "issue:i1:body", draft("Only the 503 page", ""), new Promise((done) => { saved = done }))
  const sent = [store.run(start), store.run({ ...start })]
  await Promise.resolve()
  expect(waiting).toEqual([])
  saved(true)
  await vi.waitFor(() => expect(waiting).toHaveLength(1))
  waiting[0].done({ id: "t1" })
  expect(await Promise.all(sent)).toEqual([{ id: "t1" }, { id: "t1" }])
  expect(waiting).toHaveLength(1)
})

it("does not send a waiting comment or start in the next home when the earlier save finishes", async () => {
  const { store, words, waiting } = setup()
  let generation = 1
  Object.defineProperty(store.source, "generation", { get: () => generation })
  let saved!: (taken: boolean) => void
  sendDraft(words, "issue:i1:body", draft("First home", ""), new Promise(done => { saved = done }))
  lineAt(words, "comment:i1").write("First home only")
  const sent = store.run(start)
  generation++
  saved(true)
  await vi.waitFor(() => expect(store.failure(start) || waiting.length).toBeTruthy())
  expect(waiting).toEqual([])
  expect(await sent).toBeUndefined()
  expect(store.read().issues[0].state).toBe("todo")
})

it("keeps a discarded comment out of the next profile's draft buffer", async () => {
  const saved = new Map<string, string>()
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value),
    removeItem: (key: string) => saved.delete(key),
  })
  try {
    const { store, words, waiting } = setup()
    words.keep("a")
    let generation = 1
    Object.defineProperty(store.source, "generation", { get: () => generation })
    let finish!: (taken: boolean) => void
    sendDraft(words, "issue:i1:body", draft("First", ""), new Promise(done => { finish = done }))
    const comment = lineAt(words, "comment:i1")
    comment.write("First comment")
    const sent = store.run(start)
    words.keep("b")
    generation++
    comment.write("Second comment")
    finish(true)
    expect(await sent).toBeUndefined()
    expect(waiting).toEqual([])
    expect(comment.read()).toBe("Second comment")
    expect(JSON.stringify(words.get("line:comment:i1"))).not.toContain("First comment")
    expect(saved.get(WORDS_KEY)).toContain("Second comment")
    expect(saved.get(WORDS_KEY)).not.toContain("First comment")
  } finally { vi.unstubAllGlobals() }
})

it("keeps what he writes after he pressed, and saves only what was there when he did", async () => {
  const { store, words, waiting } = setup()
  let saved!: (taken: boolean) => void
  sendDraft(words, "issue:i1:title", draft("One, on every screen", "One"), new Promise((done) => { saved = done }))
  words.set("issue:i1:body", draft("First line.", ""))
  words.set("line:comment:i1", { all: [{ text: "Ask me first" }], going: [] })
  const sent = store.run(start)
  words.set("issue:i1:body", draft("First line. Second line.", ""))
  lineAt(words, "comment:i1").write("And ano")
  saved(true)
  expect(waiting.map(({ command }) => command)).toMatchObject([{ type: "issue.update", patch: { body: "First line." } }])
  waiting[0].done({})
  await vi.waitFor(() => expect(waiting).toHaveLength(2))
  expect(waiting[1].command).toMatchObject({ type: "issue.comment", text: "Ask me first" })
  waiting[1].done({})
  await vi.waitFor(() => expect(waiting).toHaveLength(3))
  expect(waiting[2].command).toMatchObject(start)
  waiting[2].done({ id: "t1" })
  await sent
  expect(words.get("issue:i1:body")).toMatchObject({ text: "First line. Second line." })
  expect(lineAt(words, "comment:i1").read()).toBe("And ano")
})

it("saves just the chosen bot’s instructions before giving it the issue", async () => {
  const { store, words, waiting, push } = setup()
  push({ agents: [bot, { ...bot, id: "other" }] })
  words.set("bot:patch:instructions", draft("Ask first", bot.instructions))
  words.set("bot:other:instructions", draft("Only look", bot.instructions))
  const sent = store.run(start)
  expect(waiting.map(({ command }) => command)).toMatchObject([{ type: "agent.update", agent: bot.id, patch: { instructions: "Ask first" } }])
  push({ agents: [{ ...bot, instructions: "Ask first" }] })
  waiting[0].done({})
  await vi.waitFor(() => expect(waiting).toHaveLength(2))
  expect(waiting[1].command).toEqual(start)
  waiting[1].done({ id: "t1" })
  expect(await sent).toEqual({ id: "t1" })
  expect(words.get("bot:other:instructions")).toEqual(draft("Only look", bot.instructions))
})

it("does not give an issue to a bot whose pending instructions were refused without a draft", async () => {
  const { store, waiting, push } = setup()
  push({ agents: [bot] })
  void store.run({ type: "agent.update", agent: bot.id, patch: { instructions: "Ask first" } })
  const sent = store.run(start)
  expect(waiting).toHaveLength(1)
  waiting[0].fail(new Error("No"))
  expect(await sent).toBeUndefined()
  expect(waiting).toHaveLength(1)
})

it("saves what a bot does before it runs", async () => {
  const { store, words, waiting, push } = setup()
  push({ agents: [bot] })
  words.set("bot:patch:instructions", draft("Fix things, never the schema", "Fix things"))
  const sent = store.run({ type: "agent.run", agent: "patch" })
  await vi.waitFor(() => expect(waiting).toHaveLength(1))
  expect(waiting[0].command).toMatchObject({ type: "agent.update", agent: "patch", patch: { instructions: "Fix things, never the schema" }, was: { instructions: "Fix things" } })
  waiting[0].done({})
  await vi.waitFor(() => expect(waiting).toHaveLength(2))
  expect(waiting[1].command).toEqual({ type: "agent.run", agent: "patch" })
  waiting[1].done({})
  await sent
})

it("doesn't hold up a change that starts no work", () => {
  const { store, words, waiting } = setup()
  words.set("issue:i1:body", draft("Not done writing", ""))
  void store.run({ type: "issue.update", issue: "i1", patch: { priority: 1 } })
  expect(waiting.map(({ command }) => command.type)).toEqual(["issue.update"])
  expect(words.get("issue:i1:body")).toEqual(draft("Not done writing", ""))
})
