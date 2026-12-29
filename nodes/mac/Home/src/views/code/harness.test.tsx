// @vitest-environment happy-dom
import { act } from "react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { CodeSnapshot, CodeTerminalEvent } from "@/bridge/code"
import { CodeView } from "../code"
import { held, mountCode, store, task, type Mounted } from "./harness-mount"
import { TaskTerminal } from "./terminal-pane"

const screens = vi.hoisted(() => [] as { written: string[]; type: (data: string) => void; key: (e: object) => boolean }[])
vi.mock("@xterm/xterm/css/xterm.css", () => ({}))
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit() {} } }))
vi.mock("@xterm/xterm", () => ({ Terminal: class {
  cols = 80; rows = 24; options = {}; written: string[] = []; type = (_: string) => {}; key = (_: object) => true
  constructor() { screens.push(this) }
  loadAddon() {} open() {} focus() {} dispose() {}
  write(data: string) { this.written.push(data) }
  onData(fn: (data: string) => void) { this.type = fn; return { dispose() {} } }
  attachCustomKeyEventHandler(fn: (e: object) => boolean) { this.key = fn }
} }))

let v: Mounted
beforeEach(() => { screens.length = 0; localStorage.clear() })
afterEach(() => v.unmount())
const mount = (state: Partial<CodeSnapshot> = {}) => v = mountCode(client => <CodeView client={client} />, state)
const heading = () => v.el.querySelector(".code-heading h2")?.textContent
const output = (detail: CodeTerminalEvent) => act(async () => { window.dispatchEvent(new CustomEvent("remy:code-terminal", { detail })) })
const settle = () => act(async () => { await new Promise(done => setTimeout(done, 20)) })

it("shows today's screen until the Mac turns the harness on", async () => {
  mount({ harness: false })
  expect(v.el.querySelector("[aria-label=Results]")).toBeNull()
  expect(v.find("Changes")).toBeDefined()
  expect(v.find("Terminal")).toBeUndefined()
  await act(async () => v.push({ harness: true }))
  expect(v.find("Terminal")).toBeDefined()
})

it("keeps each task's unsent words apart, and gives them back after Code closes", async () => {
  mount({ threads: [task, { ...task, id: "other", title: "Other" }] })
  await v.type("Message", "For Other")
  await v.click("Fix the empty cart total, Completed")
  expect(v.field("Message").value).toBe("")
  await v.click("Other, Completed")
  expect(v.field("Message").value).toBe("For Other")
})

it("shows a reported model on its own reply, not on another task or a late reply", async () => {
  const reply = held()
  const cart = { ...task, core: "create-cart", loaded: false, steps: [] }
  const other = { ...task, id: "other", title: "Other", steps: [{ kind: "assistant" as const, text: "Unmeasured reply." }] }
  mount({ threads: [other, cart], offline: true })
  v.on("open", () => reply.promise)
  await act(async () => v.push({ offline: false }))
  expect(v.send).toHaveBeenCalledWith({ type: "open", threadId: "cart" })
  await v.click("Other, Completed")
  const model = "codex-build-" + "a".repeat(100)
  const latest = { ...cart, loaded: true, steps: [
    { kind: "assistant" as const, text: "Old reply." },
    { kind: "assistant" as const, text: "Verified reply.", reportedModel: model },
  ] }
  await act(async () => { v.push({ threads: [other, latest] }); reply.resolve() })
  expect(v.text()).toContain("Unmeasured reply.")
  expect(v.text()).not.toContain("Model reported by Codex")
  await v.click("Fix the empty cart total, Completed")
  const label = [...v.el.querySelectorAll("p")].filter(p => p.textContent?.startsWith("Model reported by Codex:"))
  expect(label.map(p => p.textContent)).toEqual([`Model reported by Codex: ${model}`])
  expect(label[0].previousElementSibling?.textContent).toBe("Verified reply.")
  await act(async () => v.push({ threads: [{ ...cart, loaded: true, steps: other.steps }] }))
  expect(v.text()).not.toContain("Model reported by Codex")
})

it("doesn't mark a task that could only read as a finished change", () => {
  mount({ threads: [task, { ...task, id: "other", title: "Other", mode: "ask", status: "completed" }] })
  const row = (name: string) => v.button(name).querySelector("svg.lucide-eye")
  expect(row("Other, Completed")).not.toBeNull()
  expect(row("Fix the empty cart total, Completed")).toBeNull()
})

it("says in the list what a task waits for and its place, as Create does", async () => {
  const waiting = (position: number) => ({ ...task, id: "other", title: "Other", status: "starting" as const, waitingFor: { position, why: "memory" as const } })
  const row = () => [...v.el.querySelectorAll<HTMLElement>("nav[aria-label=Projects] button")].find(b => b.title === "Other")!
  mount({ threads: [task, waiting(2)] })
  expect(row().getAttribute("aria-label")).toBe("Other, Waiting · This Mac is low on memory · 2nd in line")
  expect(row().textContent).toContain("2nd in line")
  await act(async () => v.push({ threads: [task, waiting(1)] }))
  expect(row().getAttribute("aria-label")).toBe("Other, Waiting · This Mac is low on memory · 1st in line")
  await act(async () => v.push({ threads: [task, { ...waiting(1), status: "running", waitingFor: undefined }] }))
  expect(row().getAttribute("aria-label")).toBe("Other, Running")
  expect(row().textContent).not.toContain("in line")
})

it("puts words from Chat into a new task without losing what he had written", async () => {
  mount()
  await v.click("New task")
  await v.type("Task", "Mine")
  await act(async () => v.push({ open: { nonce: 1, draft: "From Chat" } }))
  expect(v.field("Task").value).toBe("From Chat\n\nMine")
  expect(v.client.getSnapshot().open).toBeUndefined()
})

it("opens one side pane at a time, and Escape returns to what opened it", async () => {
  mount()
  await v.click("Commit")
  expect(v.el.querySelector("aside")?.getAttribute("aria-label")).toBe("Changes")
  expect(document.activeElement).toBe(v.button("Back to task"))
  await act(async () => { v.button("Back to task").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })) })
  expect(v.el.querySelector("aside")).toBeNull()
  expect(document.activeElement?.getAttribute("data-pane")).toBe("Changes")
})

it("says why work was refused once: in the open pane, or by the task without one", async () => {
  mount()
  await v.click("Commit")
  v.on("commit", () => { throw new Error("Git refused the commit.") })
  await v.click("Commit 3 files")
  const alerts = () => [...v.el.querySelectorAll("[role=alert]")].filter(p => p.textContent === "Git refused the commit.")
  expect(alerts().map(p => p.closest("aside")?.getAttribute("aria-label"))).toEqual(["Changes"])
  await v.click("Back to task")
  expect(alerts()).toHaveLength(1)
})

it("keeps the keyboard's place when a control goes away", async () => {
  mount()
  await v.click("New task")
  v.field("Task").focus()
  v.on("send", () => v.push({ threads: [task, { ...task, id: "new", status: "waiting", approval: { id: "a", kind: "command", detail: "npm ci" } }] }))
  await v.type("Task", "Fix it")
  await v.key("Task", { key: "Enter" })
  expect(document.activeElement).toBe(v.field("Message"))
  v.button("Allow once").focus()
  await act(async () => v.change({ status: "completed", approval: undefined }, "new"))
  expect(document.activeElement).toBe(v.field("Message"))
  v.button("Commit").focus()
  await act(async () => v.change({ changes: { ...task.changes!, uncommitted: 0, ahead: 1 } }, "new"))
  expect(v.button("Pull request")).toBeDefined()
  expect(document.activeElement).not.toBe(document.body)
})

it("lists a task's agents with it, not among the projects, and comes back from one", async () => {
  mount({ threads: [task, { ...task, id: "child", parentId: "cart", title: "Write the tests", status: "running" }] })
  expect(v.el.querySelector("nav")?.textContent).not.toContain("Write the tests")
  await act(async () => { [...v.el.querySelectorAll<HTMLElement>("[aria-label=Agents] button")][0].click() })
  expect(heading()).toBe("Write the tests")
  expect(v.find("Task options")).toBeUndefined()
  expect(v.el.querySelector("[aria-label=Results]")).toBeNull()
  await v.click("Back to the main task")
  expect(heading()).toBe(task.title)
})

it("says when a task is gone, and still starts another", async () => {
  mount()
  await act(async () => v.push({ threads: [] }))
  expect(heading()).toBe("Task unavailable")
  await v.click("New task")
  expect(v.field("Task")).not.toBeNull()
})

it("opens his shell, keeps typing in order, and reattaches with its history", async () => {
  const mountTerminal = () => v = mountCode(client => <TaskTerminal client={client} threadId="cart" />, { folders: [store] })
  mountTerminal()
  v.on("terminalOpen", async ({ terminalId = "s1" }) => {
    v.change({ terminals: [{ id: terminalId, running: true }] })
    window.dispatchEvent(new CustomEvent("remy:code-terminal", { detail: { terminalId, data: "store % " } }))
    window.dispatchEvent(new CustomEvent("remy:code-terminal", { detail: { terminalId: "someone-else", data: "secret" } }))
  })
  await settle()
  const screen = screens.at(-1)!
  expect(v.asked()).toEqual([{ type: "terminalOpen", threadId: "cart", cols: 80, rows: 24 }])
  expect(screen.written).toEqual(["store % "])
  const slow = held()
  v.on("terminalWrite", () => slow.promise)
  await act(async () => { screen.type("l"); screen.type("s"); screen.type("\r") })
  expect(v.asked().filter(c => c.type === "terminalWrite")).toHaveLength(1)
  await act(async () => slow.resolve())
  expect(v.asked().filter(c => c.type === "terminalWrite").map(c => "data" in c && c.data)).toEqual(["l", "s\r"])
  const paste = "a".repeat(15_999) + "😀".repeat(3)
  await act(async () => { screen.type(paste) })
  const parts = v.asked().slice(-2).map(c => "data" in c ? c.data : "")
  expect(parts.join("")).toBe(paste)
  expect(parts[0]).toBe("a".repeat(15_999))
  await output({ terminalId: "s1", exitCode: 1 })
  expect(v.text()).toContain("Ended · code 1")
  expect(screen.key({ key: "k", metaKey: true })).toBe(false)
  await v.click("Close shell 1")
  await settle()
  expect(v.asked().at(-1)).toEqual({ type: "terminalClose", terminalId: "s1" })
  v.change({ terminals: [{ id: "s2", running: true }] })
  v.unmount()
  const kept = v.client.getSnapshot().threads
  v = mountCode(client => <TaskTerminal client={client} threadId="cart" />, { threads: kept })
  await settle()
  expect(v.asked()).toEqual([{ type: "terminalOpen", threadId: "cart", cols: 80, rows: 24, terminalId: "s2" }])
})

it("opens a second shell pressed for while the first is still opening", async () => {
  v = mountCode(client => <TaskTerminal client={client} threadId="cart" />)
  const slow = held()
  let n = 0
  v.on("terminalOpen", async () => {
    const id = `s${++n}`
    if (id === "s1") await slow.promise
    v.change({ terminals: [...v.client.getSnapshot().threads[0].terminals ?? [], { id, running: true }] })
  })
  await settle()
  await v.click("New shell")
  await settle()
  expect(v.asked()).toHaveLength(1)
  expect(v.text()).not.toContain("lost its connection")
  await act(async () => slow.resolve())
  await settle()
  expect(v.asked()).toHaveLength(2)
  expect(v.button("Shell 2").getAttribute("aria-pressed")).toBe("true")
  await output({ terminalId: "s2", data: "second % " })
  expect(screens.at(-1)!.written).toEqual(["second % "])
})

it("shows what the agent ran first, and opens his own shell only when he asks", async () => {
  v = mountCode(client => <TaskTerminal client={client} threadId="cart" commands={<p>What it ran</p>} />)
  v.on("terminalOpen", async () => { v.change({ terminals: [{ id: "s1", running: true }] }) })
  await settle()
  expect(v.text()).toContain("What it ran")
  expect(v.asked()).toEqual([])
  await v.click("New shell")
  await settle()
  expect(v.asked()).toHaveLength(1)
  expect(v.text()).not.toContain("What it ran")
  await v.click("Commands")
  expect(v.text()).toContain("What it ran")
  expect(v.button("Shell 1").getAttribute("aria-pressed")).toBe("false")
})

it("says when a shell couldn't open", async () => {
  v = mountCode(client => <TaskTerminal client={client} threadId="cart" />)
  v.on("terminalOpen", () => { throw new Error("This task’s folder is gone.") })
  await settle()
  expect(v.text()).toContain("This task’s folder is gone.")
})
