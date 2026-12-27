import { expect, it } from "vitest"
import { emptyWork, type Command, type Issue, type Work } from "./model"
import { Outbox, type Mutation, type OutboxEntry } from "./outbox"
import { ahead } from "./store"

it("projects queued edits in order with one pass over the issues", async () => {
  const entries: OutboxEntry[] = []
  const add = (intent: Command, command: Mutation["command"]) => {
    const id = String(entries.length)
    entries.push({ id, homeKey: "a", createdAt: entries.length, attempts: 0, intent, op: { type: "core.change", key: id, command } })
  }
  const rename = (issue: string, title: string) => add({ type: "issue.update", issue, patch: { title } }, { op: "issue.update", issue, set: { title } })
  const remind = (issue: string, at?: number) => add({ type: "issue.remind", issue, at }, { op: "issue.remind", issue, at: at ?? null })
  rename("one", "First")
  remind("one", 500)
  rename("two", "Second")
  add({ type: "thread.set", thread: "chat", pinned: true }, { op: "thread.update", thread: "chat", set: { pinned: true } })
  rename("one", "Latest")
  remind("one")
  rename("missing", "Not loaded")

  const outbox = new Outbox({ update: async () => entries, clear: async () => {} }, "a", () => "a", () => {})
  await outbox.load()
  const issue = (id: string): Issue => ({ id, key: id, title: "Original", state: "todo", priority: 0, at: 1, labels: [], threads: [], remind_at: 100 })
  let visits = 0
  const untouched = { ...issue("three"), get id() { visits++; return "three" } }
  const base: Work = { ...emptyWork, threads: [{ id: "chat", title: "Chat", agent: "remy", at: 1 }], issues: [issue("one"), issue("two"), untouched] }
  const projected = outbox.project(base)
  expect(visits).toBe(1)
  expect(projected.issues[2]).toBe(untouched)
  const expected = entries.reduce((work, entry) => ahead(work, { command: entry.intent, at: entry.createdAt }), base)
  expect(projected).toStrictEqual({ ...expected, pendingCount: entries.length })
  expect(base.issues[0]).toMatchObject({ title: "Original", remind_at: 100 })
})
