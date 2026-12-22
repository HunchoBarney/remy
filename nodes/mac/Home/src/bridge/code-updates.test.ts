import { expect, it, vi } from "vitest"
import { LocalCode, type CodeSnapshot, type CodeThread } from "./code"

const task = (id: string, extra: Partial<CodeThread> = {}): CodeThread => ({
  id, folderId: "store", title: id, branch: "main", status: "running", steps: [{ kind: "user", text: "Go" }, { kind: "assistant", text: "One" }], ...extra,
})
const state = (revision: number, threads = [task("a"), task("b")]): CodeSnapshot => ({
  revision, harness: true, codex: "ready", claude: "missing", modes: ["ask"], folders: [], threads,
})
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value))
async function open(post = vi.fn()) {
  post.mockResolvedValueOnce(state(5))
  const client = new LocalCode(post)
  await client.send({ type: "refresh" })
  return { client, post, thread: (id: string) => client.getSnapshot().threads.find(t => t.id === id)! }
}

it("takes only the end of a streaming conversation and leaves every other task untouched", async () => {
  const { client, thread } = await open()
  const [a, b] = [thread("a"), thread("b")]
  await client.receiveUpdate({ since: 5, revision: 6, threads: [{ id: "a", stepsFrom: 1, steps: [{ kind: "assistant", text: "One two" }] }] })
  expect(thread("a").steps.map(s => s.text)).toEqual(["Go", "One two"])
  expect(thread("a").steps[0]).toBe(a.steps[0])
  expect(thread("b")).toBe(b)
  expect(client.getSnapshot().revision).toBe(6)
})

it("clears a field sent as null, adds new tasks and drops removed ones", async () => {
  const { client, thread } = await open()
  await client.receiveUpdate({ since: 5, revision: 6, threads: [
    { id: "a", status: "waiting", approval: { id: "one", kind: "command", detail: "npm test" } }, { ...task("c"), parentId: "a" }], removed: ["b"] })
  expect(thread("a").approval?.id).toBe("one")
  await client.receiveUpdate({ since: 6, revision: 7, github: { state: "connected" }, threads: [{ id: "a", status: "running", approval: null }] })
  expect(thread("a")).not.toHaveProperty("approval")
  expect(client.getSnapshot().threads.map(t => t.id)).toEqual(["a", "c"])
  expect(client.getSnapshot().github?.state).toBe("connected")
})

it("asks once for everything after a missed update, and ignores one it already has", async () => {
  const { client, post, thread } = await open()
  let answer = (_: CodeSnapshot) => {}
  post.mockReturnValueOnce(new Promise(done => { answer = done }))
  void client.receiveUpdate({ since: 8, revision: 9, threads: [{ id: "a", title: "Lost" }] })
  void client.receiveUpdate({ since: 9, revision: 10, threads: [{ id: "a", title: "Lost" }] })
  expect(post.mock.calls.map(([request]) => request.command.type)).toEqual(["refresh", "refresh"])
  answer(state(10, [task("a", { title: "Whole" })]))
  await vi.waitFor(() => expect(thread("a").title).toBe("Whole"))
  await client.receiveUpdate({ since: 5, revision: 6, threads: [{ id: "a", title: "Old" }] })
  expect(thread("a").title).toBe("Whole")
})

it("applies a command's own small reply, with its refusal", async () => {
  const { client, post, thread } = await open()
  post.mockResolvedValueOnce({ since: 5, revision: 6, threads: [{ id: "a", kept: { reason: "unmerged", detail: "2 commits" } }], rejection: "Not removed." })
  await expect(client.send({ type: "removeWorkspace", threadId: "a" })).rejects.toThrow("Not removed.")
  expect(thread("a").kept?.detail).toBe("2 commits")
  expect(thread("b").steps).toHaveLength(2)
  expect(client.getSnapshot().offline).toBeFalsy()
})

it("keeps what didn't change when the Mac sends everything again", async () => {
  const { client, thread } = await open()
  const [a, b] = [thread("a"), thread("b")]
  const next = copy(state(6))
  next.threads[0].steps[1].text = "One two"
  client.receive(next)
  expect(thread("a")).not.toBe(a)
  expect(thread("a").steps[0]).toBe(a.steps[0])
  expect(thread("b")).toBe(b)
  const { threads } = client.getSnapshot()
  client.receive({ ...copy(next), revision: 7 })
  expect(client.getSnapshot().threads).toBe(threads)
})
