// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest"
import { toast } from "sonner"
import { RemyClient } from "@/bridge/client"
import { TooltipProvider } from "@/components/ui/tooltip"
import { RemyProvider } from "@/state"
import { Carrier } from "@/work/carry"
import type { FileInfo } from "@/work/files"
import { MockWork } from "@/work/mock"
import type { Command, Entry, Plan, Thread, Work } from "@/work/model"
import { Refused } from "@/work/refused"
import { WorkProvider, WorkStore } from "@/work/store"
import { Create } from "./code/goal/page"
import { projectChoice } from "./nav"
import { Route, type Place } from "./route"
import { NextShell } from "./shell"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate
Element.prototype.hasPointerCapture = () => false
Element.prototype.scrollIntoView = () => {}
let root: Root | undefined
let source: MockWork
beforeEach(() => { source = new MockWork("live") })
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ""; localStorage.clear(); projectChoice.set(""); source.dispose(); vi.restoreAllMocks() })

const task = (id: string, more: Partial<Thread> = {}): Thread => ({ id, title: "Task " + id, agent: "patch", at: 1, state: "running", project: "remy", run: "run-" + id, runner: "MacBook Pro", runner_id: "dev_mac", ...more })
const chat = (id: string): Place => ({ area: "code", page: "chat", id })
const note = (name = "notes.md", words = "Ship it") => new File([words], name, { type: "text/markdown" })
const png = (name = "Screen.png") => new File([Uint8Array.from("\x89PNG\r\n\x1a\nrest", (letter) => letter.charCodeAt(0))], name, { type: "image/png" })
const info = (id: string, more: Partial<FileInfo> = {}): FileInfo => ({ id, name: id + ".md", type: "text/markdown", size: 7, text: true, ...more })

async function open(change: Partial<Work>, place: Place, page = (route: Route) => <Create route={route} />) {
  let tell = () => {}
  const subscribe = source.subscribe
  source.subscribe = (listener) => { tell = listener; return subscribe(listener) }
  let shown: Work = { ...source.read(), requests: [], threads: [], plans: [], ...change }
  vi.spyOn(source, "read").mockImplementation(() => shown)
  const now = (change: Partial<Work>) => act(async () => { shown = { ...shown, ...change }; tell() })
  const run = vi.spyOn(source, "run").mockResolvedValue({ id: "made" })
  const client = new RemyClient({ send: vi.fn(), subscribe: () => () => {} })
  const el = document.body.appendChild(document.createElement("div"))
  root = createRoot(el)
  await act(async () => root!.render(<TooltipProvider><RemyProvider client={client}><WorkProvider store={new WorkStore(source)}>{page(new Route(place))}</WorkProvider></RemyProvider></TooltipProvider>))
  const buttons = (name: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].filter((b) => (b.getAttribute("aria-label") ?? b.textContent!.trim()) === name)
  const button = (name: string) => buttons(name)[0]
  const settle = () => act(async () => { await new Promise((done) => setTimeout(done, 30)) })
  const press = async (name: string) => { await act(async () => button(name).click()); await settle() }
  const area = () => el.querySelector("textarea")!
  const type = (text: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area(), text)
    area().dispatchEvent(new Event("input", { bubbles: true }))
  })
  const give = async (event: string, key: "clipboardData" | "dataTransfer", files: File[], types = ["Files"]) => {
    const made = new Event(event, { bubbles: true, cancelable: true })
    Object.defineProperty(made, key, { value: { files, types, getData: () => "" } })
    await act(async () => { area().dispatchEvent(made) })
    await settle()
    return made.defaultPrevented
  }
  const files = () => [...el.querySelectorAll("ul[aria-label=Files] > li")].map((li) => li.querySelector("[title]")?.getAttribute("title") ?? li.getAttribute("title"))
  const sent = () => run.mock.calls.map(([command]) => command as Command)
  return { el, run, now, client, button, press, area, type, paste: (files: File[], types?: string[]) => give("paste", "clipboardData", files, types), drop: (files: File[]) => give("drop", "dataTransfer", files), files, sent, settle }
}

it("takes what he pastes, drops or picks into a new goal, and sends it with no words", async () => {
  const { press, paste, drop, files, el, button, sent, client, settle } = await open({}, { area: "code" })
  expect(button("Send").disabled).toBe(true)
  expect(await paste([png()])).toBe(true)
  expect(await drop([note()])).toBe(true)
  const picker = el.querySelector<HTMLInputElement>("input[type=file]")!
  Object.defineProperty(picker, "files", { value: [note("plan.txt")], configurable: true })
  await act(async () => { picker.dispatchEvent(new Event("change", { bubbles: true })) })
  await settle()
  expect(files()).toEqual(["Screen.png", "notes.md", "plan.txt"])
  expect(sent()).toEqual([])
  await press("Remove notes.md")
  expect(files()).toEqual(["Screen.png", "plan.txt"])
  await press("Send")
  const [command] = sent() as Extract<Command, { type: "plan.create" }>[]
  expect(command).toMatchObject({ type: "plan.create", goal: "", files: [{ name: "Screen.png", type: "image/png" }, { name: "plan.txt" }] })
  expect(await client.files.read(command.files![0].id)).toBeUndefined()
})

it("pastes words copied with a picture of them as words", async () => {
  const { paste, files } = await open({}, { area: "code" })
  expect(await paste([png()], ["text/plain", "Files"])).toBe(false)
  expect(files()).toEqual([])
})

it("keeps files in the box when they couldn't be sent, and sends exactly the same again", async () => {
  const { paste, type, press, files, run, sent, area, client } = await open({ threads: [task("a", { state: "done" })] }, chat("a"))
  await paste([note()])
  await type("Read this")
  run.mockRejectedValueOnce(new Refused("notes.md didn’t get through, so nothing was sent. Try again.", "unsent"))
  await press("Send")
  expect([area().value, files()]).toEqual(["Read this", ["notes.md"]])
  await press("Send")
  const [first, second] = sent() as Extract<Command, { type: "thread.say" }>[]
  expect(second.files).toEqual(first.files)
  expect([area().value, files()]).toEqual(["", []])
  expect(await client.files.read(first.files![0].id)).toBeUndefined()
})

it("has them in the same box when he comes back, and in no other", async () => {
  const first = await open({ threads: [task("a"), task("b")] }, chat("a"))
  await first.paste([note()])
  act(() => root?.unmount())
  document.body.innerHTML = ""
  expect((await open({ threads: [task("a"), task("b")] }, chat("b"))).files()).toEqual([])
  act(() => root?.unmount())
  document.body.innerHTML = ""
  expect((await open({ threads: [task("a"), task("b")] }, chat("a"))).files()).toEqual(["notes.md"])
})

it("says before he sends when the computer it works on can't take files", async () => {
  const { paste, el, button, press, sent } = await open({ threads: [task("a", { state: "done", runner: "Gaming PC", runner_id: "dev_pc" })] }, chat("a"))
  await paste([note()])
  expect(el.textContent).toContain("Gaming PC can’t take files yet. Update Remy there first.")
  expect(button("Send").disabled).toBe(true)
  await press("Remove notes.md")
  expect(el.textContent).not.toContain("can’t take files yet")
  expect(sent()).toEqual([])
})

it("takes ten files in one message and says so when he adds more", async () => {
  const said = vi.spyOn(toast, "error").mockReturnValue(1)
  const { paste, files } = await open({}, { area: "code" })
  await paste(Array.from({ length: 12 }, (_, i) => note(i + ".md")))
  expect(files()).toHaveLength(10)
  expect(said.mock.calls.map(([why]) => why)).toEqual(["One message takes up to 10 files."])
})

it("offers nothing outside Create, or with a brain that takes no files", async () => {
  const { button, paste, files } = await open({ files: false }, { area: "code" })
  expect(button("Add pictures or files")).toBeUndefined()
  await paste([note()])
  expect(files()).toEqual([])
  act(() => root?.unmount())
  document.body.innerHTML = ""
  await open({ files: true }, { area: "home" } as Place, (route) => <NextShell native={false} route={route} />)
  expect(document.querySelectorAll("textarea").length).toBeGreaterThan(0)
  expect(document.querySelector("input[type=file][multiple]")).toBeNull()
})

it("shows archived pictures by name and size without fetching or caching them, including Earlier", async () => {
  vi.stubGlobal("IntersectionObserver", undefined)
  onTestFinished(() => { vi.unstubAllGlobals() })
  const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPQi9sJAAIDAUY7UbARAAAAAElFTkSuQmCC"
  const picture = (id: string): FileInfo => ({ id, name: id + ".png", type: "image/png", size: atob(data).length })
  const first = picture("before"), last = picture("after")
  const entry = (file: FileInfo): Entry => ({ id: file.id, at: 1, kind: "you", text: "", files: [file] })
  const recent = entry(last)
  let deliver!: () => void
  const pending = new Promise<{ data: string }>((done) => { deliver = () => done({ data }) })
  const fetch = vi.fn(() => pending)
  const carrier = new Carrier(() => { throw new Error("No uploads") }, async () => ({}), fetch)
  const read = vi.spyOn(source, "file").mockImplementation((file) => carrier.read(file))
  Object.assign(source, { archiveHistory: async () => ({ entries: [recent], earlier: async () => ({ entries: [entry(first), recent] }) }) })
  const archived = task("past", { state: "done" })
  let route!: Route
  const { el, press, settle, sent } = await open({ files: true, archived: [archived] }, { area: "code", page: "archived", id: archived.id }, (at) => {
    route = at
    return <NextShell native={false} route={at} />
  })
  await act(async () => { await vi.dynamicImportSettled() })
  await settle()
  const log = () => el.querySelector("[role=log][aria-label='Archived conversation']")
  const pictures = () => [...log()!.querySelectorAll("ul[aria-label=Pictures] li")].map((li) => li.textContent)
  expect(pictures()).toEqual(["after.png1 KB"])
  expect(read).not.toHaveBeenCalled()
  await press("Earlier")
  expect(pictures()).toEqual(["before.png1 KB", "after.png1 KB"])
  expect(log()?.querySelector("li button, li a, li img")).toBeNull()
  expect(read).not.toHaveBeenCalled()
  await act(async () => route.go({ area: "home" }))
  expect(log()).toBeNull()
  deliver()
  await settle()
  expect(read).not.toHaveBeenCalled()
  expect(fetch).not.toHaveBeenCalled()
  expect(sent()).toEqual([])
  for (const file of [first, last]) expect((await carrier.read(file)).size).toBe(file.size)
  expect(fetch).toHaveBeenCalledTimes(2)
}, 30_000)

it("shows what he sent in the conversation, opens it, and removes it only after he says so twice", async () => {
  const file = info("fil_1", { name: "notes.md" })
  source.sent.set(file.id, new Blob(["Ship it on Friday"]))
  const log = [{ id: "1", at: 1, kind: "you", text: "", files: [file] }, { id: "2", at: 2, kind: "you", text: "And this one", removed: 1 }] as Entry[]
  source.entries = () => log
  source.delay = 0
  const { files, press, sent, el, settle } = await open({ threads: [task("a")] }, chat("a"))
  expect(files()).toEqual(["notes.md"])
  expect(el.textContent).toContain("You removed a file")
  await press("Open notes.md")
  await settle()
  const viewer = document.querySelector("[role=dialog]")!
  expect(viewer.textContent).toContain("Ship it on Friday")
  await press("Remove file")
  expect(sent()).toEqual([])
  await press("Remove")
  expect(sent()).toEqual([{ type: "file.delete", file: "fil_1" }])
  expect(document.querySelector("[role=dialog]")).toBeNull()
})

it("gives a held message back with its files, also when it has no words", async () => {
  const file = info("fil_1", { name: "notes.md" })
  source.sent.set(file.id, new Blob(["Ship it"]))
  source.delay = 0
  const log = [{ id: "2", at: 2, kind: "you", text: "", run: "later", files: [file] }] as Entry[]
  source.entries = () => log
  const { press, sent, files, el, client } = await open({ threads: [task("a", { held: [{ run: "later", text: "" }] })] }, chat("a"))
  expect(el.querySelector("[aria-label='Sent once this is done']")!.textContent).toContain("notes.md")
  await press("Edit")
  expect(sent()).toEqual([{ type: "thread.unsay", thread: "a", run: "later", files: ["fil_1"] }])
  expect(files()).toEqual(["notes.md"])
  const [{ id }] = client.words.all<{ files?: FileInfo[] }>("ask:").flatMap(([, { files = [] }]) => files)
  expect(id).not.toBe("fil_1")
  expect(await (await client.files.read(id))!.text()).toBe("Ship it")
})

it("takes nothing back while its files can't be read", async () => {
  const said = vi.spyOn(toast, "error").mockReturnValue(1)
  source.delay = 0
  const log = [{ id: "2", at: 2, kind: "you", text: "Later", run: "later", files: [info("fil_1")] }] as Entry[]
  source.entries = () => log
  const { press, sent, files, area } = await open({ threads: [task("a", { held: [{ run: "later", text: "Later" }] })] }, chat("a"))
  await press("Edit")
  expect([sent(), files(), area().value]).toEqual([[], [], ""])
  expect(said).toHaveBeenCalledOnce()
})

const goal = (more: Partial<Plan> = {}): Plan => ({ id: "pln", at: 1, title: "Launch it", goal: "Launch it", project: "remy", state: "ready", files: [info("fil_1", { name: "notes.md" }), info("fil_2", { name: "lease.pdf", type: "application/pdf", text: undefined })], pieces: [
  { id: "a", title: "Read it", text: "Read it", agent: "remy", runner: "brain", after: [], files: ["fil_1"] }, { id: "b", title: "Build it", text: "Build it", agent: "patch", runner: "dev_mac", after: [] }], ...more })

it("shows which of the goal's files each task gets, lets him change it, and starts nothing an agent couldn't read", async () => {
  const { el, press, button, sent, now } = await open({ plans: [goal()] }, { area: "code", page: "goal", id: "pln" })
  expect(button("Gets notes.md")).toBeDefined()
  expect(el.textContent).toContain("No task gets lease.pdf")
  await act(async () => { button("Gets no files").dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 })) })
  const choice = [...document.querySelectorAll<HTMLElement>("[role=menuitemcheckbox]")].find((c) => c.textContent === "lease.pdf")!
  await act(async () => choice.click())
  expect(sent().at(-1)).toMatchObject({ type: "plan.update", pieces: [{ id: "a", files: ["fil_1"] }, { id: "b", files: ["fil_2"] }] })
  const { pieces } = goal()
  await now({ plans: [goal({ pieces: [{ ...pieces[0], files: ["fil_1", "fil_2"] }, pieces[1]] })] })
  expect(el.textContent).toContain("Remy can’t open lease.pdf by itself")
  expect(button("Start 2 tasks").disabled).toBe(true)
  await now({ plans: [goal({ pieces: [pieces[0], { ...pieces[1], files: ["fil_2"] }] })] })
  await press("Start 2 tasks")
  expect(sent().at(-1)).toMatchObject({ type: "plan.start", pieces: [{ files: ["fil_1"] }, { files: ["fil_2"] }] })
})
