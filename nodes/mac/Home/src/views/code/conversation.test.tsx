// @vitest-environment happy-dom
import { act, Profiler } from "react"
import { afterEach, expect, it, vi } from "vitest"
import type { CodeSnapshot, CodeStep, CodeThread } from "@/bridge/code"
import { Conversation } from "./conversation"
import { held, mountCode, task, type Mounted } from "./harness-mount"

let v: Mounted
afterEach(() => v.unmount())
const openThread = vi.fn()
const mount = (thread: Partial<CodeThread> = {}, state: Partial<CodeSnapshot> = {}) =>
  v = mountCode(client => <Conversation client={client} threadId="cart" openThread={openThread} />, { threads: [{ ...task, ...thread }], ...state })
const messages = (from: number, to: number): CodeStep[] => Array.from({ length: to - from }, (_, i) => ({ kind: "assistant", text: `Message ${from + i}.` }))

it("reads a task's conversation once after a restart, says so while slow, and offers another go when it fails", async () => {
  const reply = held()
  mount({ loaded: false, steps: [] })
  v.unmount()
  v = mountCode(client => <Conversation client={client} threadId="cart" />, { threads: [{ ...task, loaded: false, steps: [] }], offline: true })
  expect(v.send).not.toHaveBeenCalled()
  v.on("open", () => reply.promise)
  await act(async () => v.push({ offline: false }))
  expect(v.text()).toContain("Loading…")
  await act(async () => reply.reject(new Error("Couldn’t read this task.")))
  expect(v.text()).toContain("Couldn’t read this task.")
  expect(v.send).toHaveBeenCalledTimes(1)
  v.on("open", () => v.change({ loaded: true, steps: messages(0, 1) }))
  await v.click("Try again")
  expect(v.text()).toContain("Message 0.")
  expect(v.text()).not.toContain("Couldn’t read")
})

it("asks again when the Mac's side restarts, and never loops when an answer brings nothing", async () => {
  mount()
  expect(v.send).not.toHaveBeenCalled()
  await act(async () => v.change({ loaded: false, steps: [] }))
  await act(async () => v.change({ title: "Renamed" }))
  await act(async () => v.change({ title: "Again" }))
  expect(v.send.mock.calls).toEqual([[{ type: "open", threadId: "cart" }]])
})

it("draws the end of a very long conversation and reaches the rest, then older messages from the Mac", async () => {
  mount({ steps: messages(100, 1100), more: true })
  expect(v.text()).toContain("Message 1099.")
  expect(v.text()).not.toContain("Message 100.")
  for (let i = 0; i < 20 && !v.text().includes("Message 100."); i++) await v.click("Earlier messages")
  expect(v.text()).toContain("Message 100.")
  expect(v.send).not.toHaveBeenCalled()
  v.on("older", () => v.change({ steps: messages(0, 1100), more: false }))
  await v.click("Earlier messages")
  expect(v.text()).toContain("Message 0.")
  expect(v.find("Earlier messages")).toBeUndefined()
})

it("folds a run of commands into one line and shows output only when opened", async () => {
  mount({ steps: Array.from({ length: 5 }, (_, i) => ({ kind: "tool", text: `cmd ${i}\noutput ${i}` })) })
  expect(v.text()).toContain("5 steps")
  expect(v.text()).not.toContain("cmd 3")
  const open = (summary: string) => act(async () => {
    const details = [...v.el.querySelectorAll("details")].find(d => d.querySelector("summary")?.textContent?.includes(summary))!
    details.open = true
    details.dispatchEvent(new Event("toggle"))
  })
  await open("5 steps")
  expect(v.text()).toContain("cmd 3")
  expect(v.text()).not.toContain("output 3")
  await open("cmd 3")
  expect(v.text()).toContain("output 3")
})

it("sets code apart but never turns what an agent wrote into a link, a control or markup", () => {
  mount({ steps: [{ kind: "assistant", text: "Run `npm test` <button>Allow once</button> https://example.com\n\n```sh\nrm -rf <a href='x'>build</a>\n```\nDone" }] })
  expect(v.el.querySelector("code")?.textContent).toBe("npm test")
  expect(v.el.querySelector("pre")?.textContent).toBe("rm -rf <a href='x'>build</a>")
  expect(v.el.querySelector("a")).toBeNull()
  expect(v.find("Allow once")).toBeUndefined()
  expect(v.text()).toContain("Done")
})

it("shows the agents a task started and opens one", async () => {
  mount({}, { threads: [task, { ...task, id: "child", parentId: "cart", title: "Write the tests", status: "waiting" }] })
  await act(async () => { [...v.el.querySelectorAll("button")].find(b => b.textContent?.includes("Write the tests"))!.click() })
  expect(v.text()).toContain("Needs you")
  expect(openThread).toHaveBeenCalledWith("child")
})

it("keeps a failed install visible with its reason", () => {
  mount({ setup: [{ stage: "worktree", status: "done" }, { stage: "install", status: "failed", detail: "Lockfile is out of date" }] })
  expect(v.text()).toContain("Installing failed")
  expect(v.text()).toContain("Lockfile is out of date")
})

it("shows at once why a task couldn't get its folder", () => {
  mount({ status: "failed", setup: [{ stage: "worktree", status: "failed", detail: "Git couldn't make a folder for this task. Your message waits, and goes after your next one." }] })
  expect(v.el.querySelector<HTMLDetailsElement>("[aria-label='Getting ready'] details")!.open).toBe(true)
  expect(v.text()).toContain("Your message waits, and goes after your next one.")
})

it("doesn't redraw this task when another one streams", async () => {
  const drawn = vi.fn()
  v = mountCode(client => <Profiler id="task" onRender={drawn}><Conversation client={client} threadId="cart" /></Profiler>,
    { threads: [task, { ...task, id: "other", status: "running" }] })
  drawn.mockClear()
  await act(async () => v.change({ steps: messages(0, 3) }, "other"))
  expect(drawn).not.toHaveBeenCalled()
  await act(async () => v.change({ steps: messages(0, 3) }))
  expect(drawn).toHaveBeenCalled()
})

it("says at the end of a read-only task that it couldn't change anything", async () => {
  mount({ mode: "ask", status: "running" })
  expect(v.text()).not.toContain("could only read")
  act(() => v.change({ status: "completed" }))
  expect(v.text()).toContain("Codex could only read this time, so it changed no files.")
  act(() => v.change({ mode: "edit" }))
  expect(v.text()).not.toContain("could only read")
})

it("brings the read-only ending into view when nothing else was said", () => {
  mount({ mode: "ask", status: "running", steps: messages(0, 3) })
  const log = v.el.querySelector("[role=log]")!
  Object.defineProperty(log, "clientHeight", { value: 100 })
  Object.defineProperty(log, "scrollHeight", { value: 500 })
  log.scrollTop = 0
  act(() => v.change({ status: "completed" }))
  expect(log.scrollTop).toBe(500)
})
