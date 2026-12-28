// @vitest-environment happy-dom
import { act } from "react"
import { afterEach, expect, it } from "vitest"
import type { CodeSnapshot, CodeThread } from "@/bridge/code"
import { Composer } from "./composer"
import { held, mountCode, task, type Mounted } from "./harness-mount"

let v: Mounted
afterEach(() => v.unmount())
const mount = (thread: Partial<CodeThread> = {}, state: Partial<CodeSnapshot> = {}) =>
  v = mountCode(client => <Composer client={client} threadId="cart" />, { threads: [{ ...task, ...thread }], ...state })
const running = { status: "running" } as const
const approval = { id: "a1", kind: "command", detail: "npm ci" } as const

it("keeps the text box while a task runs, steers with Return and queues with Command-Return", async () => {
  mount(running)
  await v.type("Message", "Use blue")
  await v.key("Message", { key: "Enter" })
  expect(v.field("Message").value).toBe("")
  await v.type("Message", "Then ship it")
  await v.key("Message", { key: "Enter", metaKey: true })
  expect(v.asked()).toEqual([
    { type: "message", threadId: "cart", text: "Use blue", delivery: "steer" },
    { type: "message", threadId: "cart", text: "Then ship it", delivery: "queue" },
  ])
})

it("checks the interrupted task and never sends a held message", async () => {
  const queue = [{ turnId: "original", text: "Start.", uncertain: true }, { turnId: "more", text: "And this.", uncertain: true }]
  mount({ status: "interrupted", queue })
  expect(v.text()).toContain("may have run")
  expect(v.text()).not.toContain("after your next one")
  await v.type("Message", "New work")
  await v.key("Message", { key: "Enter" })
  await v.key("Message", { key: "Enter", metaKey: true })
  expect(v.button("Send").disabled).toBe(true)
  await v.click("Check task")
  expect(v.send.mock.calls.map(([c]) => c)).toEqual([{ type: "open", threadId: "cart" }, { type: "changes", threadId: "cart" }])
  await act(async () => { v.button("Remove held message 1").click(); v.button("Remove held message 1").click() })
  await act(async () => v.change({ queue: queue.slice(1) }))
  expect(v.button("Send").disabled).toBe(true)
  await v.click("Remove held message 1")
  await act(async () => v.change({ queue: undefined }))
  expect(v.field("Message").value).toBe("New work")
  expect(v.asked()).toEqual(queue.map(({ turnId }) => ({ type: "unqueue", threadId: "cart", turnId })))
  await v.click("Send")
  expect(v.asked().at(-1)).toEqual({ type: "message", threadId: "cart", text: "New work", delivery: "steer" })
})

it("offers only Queue while a task is still waiting to start", async () => {
  mount({ status: "starting", waitingFor: { position: 1, why: "limit" } })
  expect(v.find("Steer")).toBeUndefined()
  await v.type("Message", "Next")
  await v.key("Message", { key: "Enter" })
  expect(v.asked()).toEqual([{ type: "message", threadId: "cart", text: "Next", delivery: "queue" }])
})

it("keeps Stop where it is when the task starts and Steer appears", async () => {
  mount({ status: "starting" })
  const row = () => [...v.button("Stop").parentElement!.children].map(({ textContent }) => textContent?.trim())
  const before = row()
  expect(v.find("Steer")).toBeUndefined()
  await act(async () => v.change(running))
  expect(v.button("Steer")).toBeDefined()
  expect(row()).toEqual(before)
})

it("sends once for a double press, and never on a line break, a held key or while composing", async () => {
  mount()
  await v.type("Message", "Again")
  await act(async () => { v.button("Send").click(); v.button("Send").click() })
  await v.type("Message", "Half")
  for (const init of [{ shiftKey: true }, { repeat: true }, { isComposing: true }]) await v.key("Message", { key: "Enter", ...init })
  expect(v.asked()).toHaveLength(1)
})

it("gives back a message that didn't go, ahead of what he typed since", async () => {
  mount(running)
  const reply = held()
  v.on("message", () => reply.promise)
  await v.type("Message", "Lost one")
  await v.click("Steer")
  await v.type("Message", "New one")
  await act(async () => reply.reject(new Error("No reply. Refresh to check the result.")))
  expect(v.field("Message").value).toBe("Lost one\n\nNew one")
  expect(v.text()).toContain("No reply. Refresh to check the result.")
  expect(v.client.kept?.drafts["thread:cart"]).toBe("Lost one\n\nNew one")
})

it("says a message is too long before sending it, and keeps all of it", async () => {
  mount(running)
  const long = "é".repeat(16_384)
  await v.type("Message", long + "abc")
  await v.click("Steer")
  expect(v.asked()).toEqual([])
  expect(v.text()).toContain("This message is about 3 characters too long. Shorten it and try again.")
  expect(v.field("Message").value).toBe(long + "abc")
  await v.type("Message", long)
  await v.click("Steer")
  expect(v.asked()).toEqual([{ type: "message", threadId: "cart", text: long, delivery: "steer" }])
  expect(v.text()).not.toContain("too long")
})

it("keeps an answer that is too long", async () => {
  mount({ status: "waiting", approval: { id: "q", kind: "question", detail: "" }, questions: [
    { id: "a", header: "", question: "Why?", options: [], multiple: false, freeText: true }] })
  await v.type("Answer", "a".repeat(8_193))
  await v.click("Answer")
  expect(v.asked()).toEqual([])
  expect(v.text()).toContain("This answer is about 1 character too long.")
  expect(v.field("Answer").value).toHaveLength(8_193)
})

it("sends his next one first after a failure, also when what waits isn't listed yet", async () => {
  mount({ status: "failed", setup: [{ stage: "worktree", status: "failed", detail: "Your message waits, and goes after your next one." }] })
  await v.type("Message", "Try again")
  await v.key("Message", { key: "Enter" })
  await v.type("Message", "And again")
  await v.key("Message", { key: "Enter", metaKey: true })
  expect(v.asked()).toEqual([
    { type: "message", threadId: "cart", text: "Try again", delivery: "steer" },
    { type: "message", threadId: "cart", text: "And again", delivery: "steer" },
  ])
})

it("keeps the order while a finished task's queue goes on", async () => {
  mount({ status: "completed", queue: [{ turnId: "t2", text: "Second" }] })
  await v.type("Message", "Third")
  await v.key("Message", { key: "Enter" })
  expect(v.asked()).toEqual([{ type: "message", threadId: "cart", text: "Third", delivery: "queue" }])
})

it("removes one queued message and keeps the rest", async () => {
  mount({ ...running, queue: [{ turnId: "t2", text: "Second" }, { turnId: "t3", text: "Third" }] })
  await v.click("Remove “Third”")
  expect(v.asked()).toEqual([{ type: "unqueue", threadId: "cart", turnId: "t3" }])
})

it("says what is queued is held after a stop, and sends what he writes ahead of it", async () => {
  mount({ status: "interrupted", queue: [{ turnId: "t2", text: "Second" }] })
  expect(v.text()).toContain("Waiting messages go after your next one")
  expect(v.el.querySelector("[aria-label='Queued messages']")!.textContent).toContain("Held")
  await v.type("Message", "Use blue")
  await v.click("Send")
  await v.type("Message", "And ship it")
  await v.key("Message", { key: "Enter", metaKey: true })
  expect(v.asked()).toEqual([
    { type: "message", threadId: "cart", text: "Use blue", delivery: "steer" },
    { type: "message", threadId: "cart", text: "And ship it", delivery: "queue" },
  ])
  await act(async () => v.change({ status: "completed" }))
  expect(v.text()).not.toContain("Waiting messages")
  expect(v.text()).toContain("Next")
})

it("sends what he writes once the task shows as stopped, even before Stop is answered", async () => {
  mount(running)
  const answer = held()
  v.on("stop", () => answer.promise)
  await v.click("Stop")
  await act(async () => v.push({ threads: [{ ...task, status: "interrupted" }] }))
  await v.type("Message", "Do the header first")
  await v.key("Message", { key: "Enter" })
  expect(v.asked().map(({ type }) => type)).toEqual(["stop", "message"])
  expect(v.field("Message").value).toBe("")
  await act(async () => answer.resolve())
})

it("lets him answer an agent a task started, but not write to it or stop it", async () => {
  mount({ parentId: "main", status: "waiting", approval })
  expect(v.field("Message")).toBeNull()
  expect(v.find("Stop")).toBeUndefined()
  expect(v.text()).toContain("Write to it or stop it there.")
  await v.click("Allow once")
  expect(v.asked()).toEqual([{ type: "answer", threadId: "cart", approvalId: "a1", allow: true }])
})

it("keeps Stop when offline, but sends nothing", async () => {
  mount(running, { offline: true })
  await v.type("Message", "Hello")
  await v.key("Message", { key: "Enter" })
  expect(v.asked()).toEqual([])
  expect(v.field("Message").value).toBe("Hello")
  await v.click("Stop")
  expect(v.asked()).toEqual([{ type: "stop", threadId: "cart" }])
})

it("says when Stop wasn't confirmed, and lets him press it again", async () => {
  mount(running)
  v.on("stop", () => { throw new Error("Action not confirmed. Check Code.") })
  await v.click("Stop")
  expect(v.text()).toContain("Action not confirmed.")
  expect(v.button("Stop").disabled).toBe(false)
})

it("allows a command once, with no second question, even though other tasks moved on", async () => {
  mount({ status: "waiting", approval })
  const allow = v.button("Allow once")
  expect(allow.closest("[data-clear]")?.textContent, "notices keep off it").toContain(approval.detail)
  act(() => v.push({ threads: [...v.client.getSnapshot().threads, { ...task, id: "other", status: "running" }] }))
  await act(async () => { allow.click(); allow.click() })
  expect(v.asked()).toEqual([{ type: "answer", threadId: "cart", approvalId: "a1", allow: true }])
})

it("doesn't allow a command that changed under the button", async () => {
  mount({ status: "waiting", approval })
  const allow = v.button("Allow once")
  await act(async () => {
    v.change({ approval: { ...approval, detail: "rm -rf build" } })
    allow.click()
  })
  expect(v.asked()).toEqual([])
  expect(v.text()).toContain("rm -rf build")
})

it("answers a question with an option, several, or his own words", async () => {
  mount({ status: "waiting", approval: { id: "q", kind: "question", detail: "?" }, questions: [
    { id: "one", header: "", question: "Which?", options: [{ label: "A", description: "" }, { label: "B", description: "" }], multiple: false, freeText: true },
    { id: "many", header: "", question: "Where?", options: [{ label: "Cart", description: "" }, { label: "Email", description: "" }], multiple: true, freeText: false },
  ] })
  const boxes = [...v.el.querySelectorAll<HTMLInputElement>("input[type=radio], input[type=checkbox]")]
  expect(v.button("Answer").disabled).toBe(true)
  await act(async () => { boxes[0].click() })
  expect(v.text()).toContain("1 of 2 answered")
  await act(async () => { boxes[2].click() })
  await act(async () => { boxes[3].click() })
  await v.type("Another answer", "Neither")
  expect(boxes[0].checked).toBe(false)
  await act(async () => { v.button("Answer").click() })
  expect(v.asked()).toEqual([{ type: "answerQuestion", threadId: "cart", approvalId: "q", answers: { one: ["Neither"], many: ["Cart", "Email"] } }])
})

it("can skip a question", async () => {
  mount({ status: "waiting", approval: { id: "q", kind: "question", detail: "Which file?" } })
  expect(v.find("Allow once")).toBeUndefined()
  await v.click("Skip")
  expect(v.asked()).toEqual([{ type: "answer", threadId: "cart", approvalId: "q", allow: false }])
})

it("takes a follow-up while Codex starts, and gives it back with the reason when it can't go", async () => {
  mount({ status: "completed" }, { codex: "starting" })
  const reply = held()
  v.on("message", () => reply.promise)
  await v.type("Message", "And the total")
  await v.key("Message", { key: "Enter" })
  await v.key("Message", { key: "Enter" })
  expect(v.asked()).toEqual([{ type: "message", threadId: "cart", text: "And the total", delivery: "steer" }])
  expect(v.field("Message").value).toBe("")
  await act(async () => reply.reject(new Error("Connect ChatGPT first.")))
  expect(v.field("Message").value).toBe("And the total")
  expect(v.text()).toContain("Connect ChatGPT first.")
})

it("offers sign-in where Send would be, then waits for the browser", async () => {
  mount({}, { codex: "signedOut" })
  expect(v.find("Send")).toBeUndefined()
  await v.click("Connect ChatGPT")
  expect(v.asked()).toEqual([{ type: "connect" }])
  expect(v.text()).toContain("Finish signing in in your browser")
  await v.click("Connect ChatGPT")
  expect(v.asked()).toHaveLength(2)
})

it("doesn't offer to continue a task from before the harness", () => {
  mount({ readOnly: true })
  expect(v.field("Message")).toBeNull()
  expect(v.find("Send")).toBeUndefined()
  expect(v.text()).toContain("Start a new task to continue.")
})

it("does not switch a task to a new model until he chooses it and sends", async () => {
  mount({ model: "a", queue: [{ turnId: "next", text: "Check it" }] }, { models: [{ id: "b", name: "B", efforts: [] }] })
  await v.type("Message", "Continue")
  await v.key("Message", { key: "Enter" })
  expect(v.asked()).toEqual([])
  expect(v.field("Message").value).toBe("Continue")
  const select = v.el.querySelector<HTMLSelectElement>('select[aria-label="Model for next message"]')!
  expect(select.value).toBe("")
  await act(async () => {
    select.value = "b"
    select.dispatchEvent(new Event("change", { bubbles: true }))
  })
  expect(v.asked()).toEqual([])
  await v.key("Message", { key: "Enter" })
  expect(v.asked()).toEqual([{ type: "send", threadId: "cart", folderId: "store", text: "Continue", model: "b" }])
})
