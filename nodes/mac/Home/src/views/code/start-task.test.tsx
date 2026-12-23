// @vitest-environment happy-dom
import { act, useState } from "react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { CodeClient, CodeSnapshot } from "@/bridge/code"
import { held, mountCode, store, task, type Mounted } from "./harness-mount"
import { pickModel, StartTask } from "./start-task"

let v: Mounted
beforeEach(() => localStorage.clear())
afterEach(() => { v.unmount(); vi.useRealTimers() })
const started = vi.fn()
const notes = { ...store, id: "notes", name: "Notes", path: "/Projects/Notes", project: { ...store.project!, dirty: { staged: 0, unstaged: 0, untracked: 0 } } }
const models = [{ id: "big", name: "Big", efforts: ["low", "high"], defaultEffort: "low" }, { id: "small", name: "Small", efforts: [] }]
function Page({ client, first }: { client: CodeClient; first?: string }) {
  const [folderId, pick] = useState(first)
  return <StartTask client={client} folderId={folderId} pick={pick} started={started} />
}
const mount = (state: Partial<CodeSnapshot> = {}, first: string | undefined = "store") => {
  started.mockClear()
  return v = mountCode(client => <Page client={client} first={first} />, { threads: [], ...state })
}

it("starts with the project's usual choices, and opens the new task", async () => {
  mount({ models, defaultModel: "big" })
  v.on("send", () => v.push({ threads: [{ ...task, id: "new", steps: [{ kind: "user", text: "Fix it" }] }] }))
  await v.type("Task", "Fix it")
  await v.key("Task", { key: "Enter" })
  expect(v.asked()).toEqual([{ type: "send", folderId: "store", text: "Fix it", mode: "edit", model: "big", effort: "low" }])
  expect(started).toHaveBeenCalledWith("new")
})

it("starts a second task in the same project while the first is still starting, and doesn't pull him away from it", async () => {
  mount({ threads: [{ ...task, id: "busy", status: "running" }] })
  const reply = held()
  v.on("send", () => reply.promise)
  await v.type("Task", "First")
  await v.click("Start")
  expect(v.text()).toContain("Starting…")
  await v.type("Task", "Second")
  await v.click("Start")
  expect(v.asked().map(c => "text" in c && c.text)).toEqual(["First", "Second"])
  await v.type("Task", "Third")
  await act(async () => { v.push({ threads: [{ ...task, id: "one" }, { ...task, id: "two" }] }); reply.resolve() })
  expect(started).not.toHaveBeenCalled()
  expect(v.field("Task").value).toBe("Third")
})

it("takes messages while Codex starts and shows each one waiting, with the model he picked here before", async () => {
  localStorage.setItem("remy.code.choices", JSON.stringify({ store: { model: "small", effort: "high" } }))
  mount({ codex: "starting" })
  const first = held(), second = held()
  v.on("send", ({ text }) => (text === "First" ? first : second).promise)
  const waiting = () => [...v.el.querySelectorAll("[aria-label=Starting] li")].map(row => row.textContent)
  await v.type("Task", "First")
  await v.key("Task", { key: "Enter" })
  await v.key("Task", { key: "Enter" })
  await v.type("Task", "Second")
  await v.key("Task", { key: "Enter" })
  expect(waiting()).toEqual(["WaitingFirst", "WaitingSecond"])
  expect(v.field("Task").value).toBe("")
  await act(async () => v.push({ codex: "ready", models, defaultModel: "big" }))
  expect(waiting()).toEqual(["Starting…First", "Starting…Second"])
  await act(async () => { first.resolve(); second.reject(new Error("Connect ChatGPT first.")) })
  expect(waiting()).toEqual([])
  expect(v.field("Task").value).toBe("Second")
  expect(v.text()).toContain("Connect ChatGPT first.")
  expect(v.asked()).toEqual(["First", "Second"].map(text => ({ type: "send", folderId: "store", text, mode: "edit", model: "small", effort: "high" })))
})

it("stays with the project he moved to while a task was starting in another", async () => {
  mount({ folders: [store, notes] })
  const slow = held()
  v.on("send", async () => { await slow.promise; v.push({ threads: [{ ...task, id: "new" }] }) })
  await v.type("Task", "Fix it")
  await v.click("Start")
  await v.click("Project: Store")
  await act(async () => { [...document.querySelectorAll<HTMLElement>("[role=option]")].find(o => o.textContent?.includes("Notes"))!.click() })
  expect(v.find("Project: Notes")).toBeDefined()
  expect(v.text()).toContain("Starting…")
  await act(async () => { slow.resolve(); await new Promise(done => setTimeout(done, 20)) })
  expect(v.text()).not.toContain("Starting…")
  expect(started).not.toHaveBeenCalled()
})

it("starts once for a double press and gives the words back when it fails", async () => {
  mount()
  v.on("send", () => { throw new Error("No reply. Refresh to check the result.") })
  await v.type("Task", "Fix it")
  await act(async () => { v.button("Start").click(); v.button("Start").click() })
  expect(v.asked()).toHaveLength(1)
  expect(v.field("Task").value).toBe("Fix it")
  expect(v.text()).toContain("No reply.")
  expect(started).not.toHaveBeenCalled()
})

it("keeps a first message that is too long, and says so", async () => {
  mount()
  await v.type("Task", "a".repeat(33_768))
  await v.click("Start")
  expect(v.asked()).toEqual([])
  expect(v.text()).toContain("This message is about 1,000 characters too long.")
  expect(v.field("Task").value).toHaveLength(33_768)
})

it("says how many files are uncommitted and includes them only when he ticks it, for that project", async () => {
  mount({ folders: [store, notes] })
  expect(v.text()).toContain("3 edited · 1 new")
  await act(async () => { v.el.querySelector<HTMLElement>("[role=checkbox]")!.click() })
  await v.type("Task", "Fix it")
  await v.click("Start")
  expect(v.asked()[0]).toMatchObject({ includeUncommitted: true })
  await v.click("Project: Store")
  await v.click("Notes/Projects/Notes")
  expect(v.text()).not.toContain("uncommitted")
  await v.type("Task", "Another")
  await v.click("Start")
  expect(v.asked()[1]).not.toHaveProperty("includeUncommitted")
})

it("remembers model and effort for each project", async () => {
  mount({ folders: [store, notes], models, defaultModel: "big" })
  await v.menu("Model: Big, low")
  await v.click("High")
  v.unmount()
  mount({ folders: [store, notes], models, defaultModel: "big" })
  expect(v.find("Model: Big, high")).toBeDefined()
  v.unmount()
  mount({ folders: [store, notes], models, defaultModel: "big" }, "notes")
  expect(v.find("Model: Big, low")).toBeDefined()
})

it("falls back when a remembered model or effort is gone", () => {
  mount()
  expect(pickModel(models, "big", { model: "retired", effort: "high" })).toEqual({ model: models[0], effort: "high" })
  expect(pickModel(models, "big", { model: "small", effort: "high" })).toEqual({ model: models[1], effort: undefined })
  expect(pickModel([], undefined, undefined)).toBeUndefined()
})

it("doesn't remove a project while a task's tests or commit still run", async () => {
  mount({ folders: [store, notes], threads: [{ ...task, folderId: "notes", tests: { runId: "r", state: "running" } }] })
  await v.click("Project: Store")
  expect(v.button("Remove Notes").disabled).toBe(true)
  await act(async () => v.change({ tests: { runId: "r", state: "passed" }, busy: "commit" }))
  expect(v.button("Remove Notes").disabled).toBe(true)
  await act(async () => v.change({ busy: undefined }))
  expect(v.button("Remove Notes").disabled).toBe(false)
})

it("finds a project by name or path and removes one, but not while it works", async () => {
  mount({ folders: [store, notes], threads: [{ ...task, folderId: "notes", status: "running" }] })
  await v.click("Project: Store")
  expect(v.button("Remove Notes").disabled).toBe(true)
  await v.click("Remove Store")
  expect(v.asked()).toEqual([{ type: "removeFolder", folderId: "store" }])
  await act(async () => {
    const input = document.querySelector<HTMLInputElement>("[data-slot=command-input]")!
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "projects/no")
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
  expect(v.find("Remove Notes")).toBeDefined()
  expect(v.find("Remove Store")).toBeUndefined()
})

it("starts from another branch, with the latest from GitHub", async () => {
  mount()
  v.on("branches", () => v.push({ folders: [{ ...store, branches: [
    { name: "main", remote: false, current: true, default: true }, { name: "release/2", remote: false, current: false, default: false }] }] }))
  await v.click("Start from: main")
  await act(async () => { await new Promise(done => setTimeout(done, 5)) })
  await act(async () => { document.querySelector<HTMLElement>("[aria-label='Start from'] [role=checkbox]")!.click() })
  await v.click("release/2")
  await v.type("Task", "Patch it")
  await v.click("Start")
  expect(v.asked().at(-1)).toMatchObject({ type: "send", base: "release/2", startFromOrigin: true })
})

it("says why a folder was refused and what to do, and keeps his words", async () => {
  const bad = (problem: NonNullable<typeof store.problem>) => ({ ...store, project: undefined, setup: undefined, problem })
  mount({ folders: [bad({ reason: "noCommits", detail: "x" })] })
  await v.type("Task", "Keep me")
  expect(v.text()).toContain("This project has no commits yet. Make the first one, then choose it again.")
  expect(v.button("Start").disabled).toBe(true)
  await act(async () => v.push({ folders: [bad({ reason: "somethingNew", detail: "Git’s index is damaged." })] }))
  expect(v.text()).toContain("Git’s index is damaged.")
  await act(async () => v.push({ folders: [store] }))
  expect(v.field("Task").value).toBe("Keep me")
  expect(v.button("Start").disabled).toBe(false)
})

it("shows what the Mac warns about in a project, and still starts", async () => {
  const detail = "Some files go through a program tasks don’t run."
  mount({ folders: [{ ...store, project: { ...store.project!, warnings: [{ reason: "filters", detail }] } }] })
  await v.type("Task", "Fix it")
  expect(v.text()).toContain(detail)
  expect(v.button("Start").disabled).toBe(false)
})

it("opens a project found inside a folder that holds several", async () => {
  const parent = { ...store, id: "parent", name: "Code", path: "/Code", project: undefined, setup: undefined,
    problem: { reason: "notRepository", detail: "", repositories: ["/Code/shop", "/Code/tools/deploy"] } }
  mount({ folders: [parent] }, "parent")
  v.on("openRepository", ({ path }) => v.push({ folders: [{ ...store, id: "deploy", name: "deploy", path }] }))
  await v.click("tools/deploy")
  expect(v.asked()).toEqual([{ type: "openRepository", folderId: "parent", path: "/Code/tools/deploy" }])
  expect(v.find("Project: deploy")).toBeDefined()
})

it("always has a text box, and asks for a project first", async () => {
  mount({ folders: [] }, undefined)
  expect(v.field("Task")).not.toBeNull()
  v.on("chooseFolder", () => { throw new Error("Cancelled.") })
  await v.click("Choose project")
  await v.click("Choose folder…")
  expect(v.text()).not.toContain("Cancelled.")
  v.on("chooseFolder", () => v.push({ folders: [store] }))
  await v.click("Choose project")
  await v.click("Choose folder…")
  expect(v.find("Project: Store")).toBeDefined()
})

it("saves suggested commands only when he confirms them", async () => {
  mount({ folders: [{ ...store, setup: { suggestedInstall: "npm ci", suggestedTest: "npm test" } }] })
  await v.click("Set up install and tests")
  expect(v.asked()).toEqual([])
  expect(v.field("Install").value).toBe("npm ci")
  await v.type("Test", "npm run check")
  v.on("saveSetup", () => { throw new Error("Can’t save coding history.") })
  await v.click("Save commands")
  expect(v.text()).toContain("Can’t save coding history.")
  v.on("saveSetup", () => {})
  await v.click("Save commands")
  expect(v.asked().at(-1)).toEqual({ type: "saveSetup", folderId: "store", install: "npm ci", test: "npm run check" })
  expect(v.field("Install")).toBeNull()
})
