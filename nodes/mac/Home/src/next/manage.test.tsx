// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { toast } from "sonner"
import { RemyClient } from "@/bridge/client"
import { Toaster } from "@/components/ui/sonner"
import { TooltipProvider } from "@/components/ui/tooltip"
import { RemyProvider } from "@/state"
import { MockWork } from "@/work/mock"
import { live, type Work } from "@/work/model"
import { WorkProvider, WorkStore } from "@/work/store"
import { projectChoice } from "./nav"
import { Route, threadPlace } from "./route"
import { NextShell } from "./shell"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate
vi.mock("@/lib/dither", () => ({ useDither: () => false }))
vi.mock("@/components/details", () => ({ DetailHost: () => null }))
vi.mock("@/views/home", () => ({ Home: () => null }))
vi.mock("@/views/inbox", () => ({ Inbox: () => null }))

let root: Root | undefined
beforeEach(() => { vi.useFakeTimers(); projectChoice.set("") })
afterEach(() => { toast.dismiss(); act(() => root?.unmount()); document.body.innerHTML = ""; vi.useRealTimers() })

async function open(at: string, change: Partial<Work> = {}) {
  const source = new MockWork("live"), errors: string[] = []
  const read = source.read
  source.read = () => { const work = read.call(source); return Object.keys(change).length ? (cached.of === work ? cached.as! : (cached.of = work, cached.as = { ...work, ...change })) : work }
  const cached: { of?: Work; as?: Work } = {}
  const thread = (id: string) => source.read().threads.find((t) => t.id === id)
  const route = new Route(at.startsWith("project:") ? { area: "code" } : threadPlace(thread(at)!))
  if (at.startsWith("project:")) projectChoice.set(at.slice(8))
  const store = new WorkStore(source, (message) => errors.push(message))
  const client = new RemyClient({ send: vi.fn(), subscribe: () => () => {} })
  vi.spyOn(client, "stopRun").mockResolvedValue(true as never)
  const el = document.body.appendChild(document.createElement("div"))
  root = createRoot(el)
  await act(async () => root!.render(<TooltipProvider><RemyProvider client={client}><WorkProvider store={store}><NextShell native={false} route={route} /><Toaster /></WorkProvider></RemyProvider></TooltipProvider>))
  await act(() => vi.dynamicImportSettled())
  const pass = (ms = 300) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
  const named = (b: Element) => b.getAttribute("aria-label") ?? b.textContent!.trim()
  const button = (name: string) => [...document.querySelectorAll<HTMLElement>("button, [role=menuitem]")].find((b) => named(b) === name)
  /** Opens a menu from the keyboard, then picks from it. */
  const menu = async (name: string, item?: string) => {
    await act(async () => { const trigger = button(name)!; trigger.focus(); trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })) })
    await pass()
    if (item) { await act(async () => button(item)!.click()); await pass() }
  }
  const press = async (name: string) => { await act(async () => button(name)!.click()); await pass() }
  const write = (text: string) => act(async () => {
    const box = document.querySelector<HTMLInputElement>("[role=dialog] input")!
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(box, text)
    box.dispatchEvent(new Event("input", { bubbles: true }))
  })
  const items = () => [...document.querySelectorAll("[role=menuitem]")].map((i) => i.textContent)
  const dialog = () => document.querySelector("[role=dialog], [role=alertdialog]")
  return { source, store, route, errors, pass, button, menu, press, write, items, dialog, thread }
}

it("renames a goal, and keeps his words open when that is refused", async () => {
  const { source, errors, menu, write, press, dialog, thread } = await open("folders")
  await menu("Goal options", "Rename")
  const run = vi.spyOn(source, "run").mockRejectedValueOnce(new Error("Remy didn’t answer. Try again."))
  await write("  Worktrees, at last  ")
  await press("Save")
  expect(errors).toEqual(["Remy didn’t answer. Try again."])
  expect(dialog()!.querySelector("input")!.value).toBe("  Worktrees, at last  ")
  await press("Save")
  expect(run.mock.calls[1][0]).toEqual({ type: "thread.rename", thread: "folders", title: "Worktrees, at last", was: "Accept worktrees and detached folders" })
  expect(thread("folders")!.title).toBe("Worktrees, at last")
  expect(dialog()).toBeNull()
})

it("shows a name given on another device before his replaces it", async () => {
  const { source, pass, menu, write, press, dialog, thread } = await open("folders")
  await menu("Goal options", "Rename")
  await write("Mine")
  act(() => void source.run({ type: "thread.rename", thread: "folders", title: "Theirs", was: "" }))
  await pass()
  expect(dialog()!.textContent).toContain("Changed on another device: Theirs")
  await press("Replace it")
  expect(thread("folders")!.title).toBe("Mine")
})

it("takes a chat away at once, brings it back on Undo, and deletes it once that is over", async () => {
  const { store, route, pass, menu, press, thread } = await open("folders")
  const shown = () => store.read().threads.some((t) => t.id === "folders")
  const place = route.read()
  await menu("Goal options", "Delete")
  expect([shown(), Boolean(thread("folders"))]).toEqual([false, true])
  expect(route.read()).toEqual({ area: "code" })
  await press("Undo")
  expect(shown()).toBe(true)
  expect(route.read()).toEqual(place)
  await pass(10_000)
  expect(thread("folders")).toBeTruthy()
  await menu("Goal options", "Delete")
  await pass(5_000)
  expect(thread("folders")).toBeTruthy()
  await pass(1_500)
  expect(thread("folders")).toBeUndefined()
})

it("takes back the newest delete with ⌘Z, and leaves what he typed since to its field", async () => {
  const { store, pass, route, menu } = await open("folders")
  const shown = (id: string) => store.read().threads.some((t) => t.id === id)
  const undo = (on: Element = document.body) => act(async () => { on.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true, bubbles: true, cancelable: true })) })
  const other = store.read().threads.find((t) => t.id !== "folders" && !live(t.state) && !store.read().threads.some((c) => c.parent === t.id))!
  await menu("Goal options", "Delete")
  act(() => route.go(threadPlace(other)))
  await pass()
  await menu("Chat options", "Delete")
  expect([shown("folders"), shown(other.id)]).toEqual([false, false])
  const box = document.body.appendChild(document.createElement("input"))
  await undo(box)
  await pass()
  expect(shown(other.id)).toBe(true)
  await menu("Chat options", "Delete")
  box.dispatchEvent(new Event("input", { bubbles: true }))
  await undo(box)
  expect(shown(other.id)).toBe(false)
  await undo()
  await pass()
  expect([shown("folders"), shown(other.id)]).toEqual([false, true])
  await undo()
  await pass()
  expect(shown("folders")).toBe(true)
})

it("leaves him where he went while a chat was being stopped", async () => {
  const { source, route, pass, menu, press, thread } = await open("ship")
  const really = source.run.bind(source)
  let go = () => {}
  vi.spyOn(source, "run").mockImplementation(async (command) => { if (command.type === "stop") await new Promise<void>((done) => { go = done }); return really(command) })
  await menu("Goal options", "Stop and delete…")
  await press("Stop and delete")
  const place = threadPlace(thread("folders")!)
  act(() => route.go(place))
  await act(async () => go())
  await pass()
  expect(document.body.textContent).toContain("Deleting “Get reconnecting solid before Friday” and the chats it started")
  expect(route.read()).toEqual(place)
  await press("Undo")
  expect(route.read()).toEqual(place)
})

it("stops a chat that is working, with everything under it, before it deletes any of it", async () => {
  const { source, errors, pass, menu, press, dialog, thread } = await open("ship")
  const run = vi.spyOn(source, "run")
  await menu("Goal options", "Stop and delete…")
  expect(dialog()!.textContent).toContain("Get reconnecting solid before Friday")
  expect(dialog()!.textContent).toContain("The chats it started are deleted too.")
  await press("Cancel")
  expect(run).not.toHaveBeenCalled()
  await menu("Goal options", "Stop and delete…")
  await press("Stop and delete")
  expect(run.mock.calls.map(([c]) => c.type)).toEqual(["stop", "thread.delete"])
  await pass(7_000)
  expect(["ship", "reconnect", "reconnect-ui", "reconnect-logs"].filter(thread)).toEqual([])
  expect(errors).toEqual([])
})

it("deletes nothing when what is going can't be stopped", async () => {
  const { source, menu, press, thread } = await open("ship")
  const run = vi.spyOn(source, "run").mockResolvedValue({ unconfirmed: ["ship"] })
  await menu("Goal options", "Stop and delete…")
  await press("Stop and delete")
  expect(run.mock.calls.map(([c]) => c.type)).toEqual(["stop"])
  expect(thread("ship")).toBeTruthy()
})

it("offers Delete only where the brain can, and nothing while offline", async () => {
  const old = await open("folders", { deletes: false })
  await old.menu("Goal options")
  expect(old.items()).toEqual(["Rename", "Pin", "Archive"])
  act(() => root!.unmount())
  document.body.innerHTML = ""
  const away = await open("folders", { offline: true })
  await away.menu("Goal options")
  expect([...document.querySelectorAll("[role=menuitem]")].map((i) => i.hasAttribute("data-disabled"))).toEqual([true, true, true, true])
})

it("renames a project, and says what goes with it before it deletes one", async () => {
  const { source, pass, menu, write, press, dialog, thread } = await open("project:remy")
  await menu("Project options", "Rename")
  await write("Remy app")
  await press("Save")
  expect(source.read().projects.find((p) => p.id === "remy")!.name).toBe("Remy app")
  await menu("Project options", "Stop and delete…")
  expect(dialog()!.textContent).toContain("Its chats, issues and plans are deleted for good. Its bots stay, paused. Your own folders and GitHub aren’t touched.")
  await press("Stop and delete")
  await pass(1_000)
  const work = source.read()
  expect(work.projects.map((p) => p.id)).not.toContain("remy")
  expect([thread("folders"), work.issues.find((i) => i.project === "remy")]).toEqual([undefined, undefined])
  expect(work.agents.find((a) => a.id === "patch")).toMatchObject({ project: undefined, paused: true })
  expect(projectChoice.read()).toBe("")
})

const set = (source: MockWork, change: Partial<Work>) => (source as unknown as { set: (change: Partial<Work>) => void }).set(change)
const planned = (source: MockWork) => source.read().plans![0]
async function plan() {
  const it = await open("folders")
  void it.source.run({ type: "plan.create", project: "remy", goal: "Launch the site", key: "p" })
  await it.pass(20_000)
  const { id, pieces } = planned(it.source)
  act(() => it.route.go({ area: "code", page: "goal", id }))
  await it.pass()
  return { ...it, id, start: async () => { void it.source.run({ type: "plan.start", plan: id, pieces }); await it.pass(1_000) } }
}

it("renames and deletes a goal that is still a plan", async () => {
  const { source, store, route, pass, menu, write, press, id } = await plan()
  await menu("Goal options", "Rename")
  await write("Launch day")
  await press("Save")
  expect(planned(source).title).toBe("Launch day")
  expect(document.querySelector(`[aria-label=Create] [title="Launch day"]`)).toBeTruthy()
  await menu("Goal options", "Delete")
  expect([store.read().plans, route.read()]).toEqual([[], { area: "code" }])
  await press("Undo")
  expect(route.read()).toEqual({ area: "code", page: "goal", id })
  await menu("Goal options", "Delete")
  await pass(7_000)
  expect(source.read().plans).toEqual([])
})

it("stops a planned goal's agents, then deletes their chats with it", async () => {
  const { source, store, errors, pass, menu, press, dialog, start } = await plan()
  await start()
  const team = planned(source).pieces.flatMap((p) => p.thread ?? [])
  expect(team.length).toBeGreaterThan(0)
  await menu("Goal options", "Stop and delete…")
  expect(dialog()!.textContent).toContain("Its agents’ chats are deleted too.")
  await press("Stop and delete")
  expect(store.read().threads.filter((t) => team.includes(t.id))).toEqual([])
  await pass(7_000)
  expect(source.read().plans).toEqual([])
  expect(source.read().threads.filter((t) => team.includes(t.id))).toEqual([])
  expect(errors).toEqual([])
})

it("stops a helper he went on with himself too, before it goes with its chat", async () => {
  const { source, menu, press } = await open("ship")
  act(() => set(source, { threads: source.read().threads.map((t) => (t.id === "reconnect" ? { ...t, detached: true } : t)) }))
  const run = vi.spyOn(source, "run")
  await menu("Goal options", "Stop and delete…")
  await press("Stop and delete")
  expect(run.mock.calls.flatMap(([c]) => (c.type === "stop" ? [c.thread] : []))).toEqual(["ship", "reconnect"])
})

it("asks before a chat he went on with himself goes with the goal that started it, also with nothing going", async () => {
  const { source, store, menu, press, dialog, thread } = await open("ship")
  act(() => set(source, { threads: source.read().threads.map((t) => ({ ...t, state: "done" as const, ...(t.id === "reconnect" && { detached: true }) })) }))
  await menu("Goal options", "Delete…")
  expect(dialog()!.textContent).toContain(`That includes “${thread("reconnect")!.title}”, which you went on with yourself.`)
  expect(store.read().threads.some((t) => t.id === "ship")).toBe(true)
  await press("Delete")
  expect(store.read().threads.some((t) => t.id === "ship" || t.id === "reconnect")).toBe(false)
})

it("leaves a goal whose project was deleted, since nothing of it is left", async () => {
  const { source, route, errors, pass, press, button } = await open("folders")
  expect(route.read().id).toBe("folders")
  const own = [...document.querySelectorAll("[aria-label=Create] section")].find((g) => g.getAttribute("aria-label") === "remy")!.querySelector<HTMLElement>("[aria-label='Project options']")!
  await act(async () => { own.focus(); own.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })) })
  await pass()
  await act(async () => button("Stop and delete…")!.click())
  await pass()
  await press("Stop and delete")
  await pass(1_000)
  expect([source.read().projects.some((p) => p.id === "remy"), route.read()]).toEqual([false, { area: "code" }])
  expect(errors).toEqual([])
})

it("stops a task that started while the one before it was being stopped", async () => {
  const { source, pass, menu, press, start } = await plan()
  await start()
  const [first] = planned(source).pieces.flatMap((p) => p.thread ?? [])
  const really = source.run.bind(source), stops: string[] = []
  vi.spyOn(source, "run").mockImplementation(async (command) => {
    const answer = await really(command)
    if (command.type !== "stop") return answer
    stops.push(command.thread!)
    if (stops.includes("next")) return answer
    const { threads, plans } = source.read()
    set(source, { threads: [{ ...threads.find((t) => t.id === first)!, id: "next", state: "running" }, ...threads], plans: plans!.map((p) => ({ ...p, pieces: [...p.pieces, { ...p.pieces[0], id: "next", thread: "next", after: [], state: "going" as const }] })) })
    return answer
  })
  await menu("Goal options", "Stop and delete…")
  await press("Stop and delete")
  await pass(1_000)
  expect(stops.at(-1)).toBe("next")
  expect(live(source.read().threads.find((t) => t.id === "next")!.state)).toBe(false)
})

it("says what the tasks after it lose before it deletes a finished one's chat", async () => {
  const { source, route, pass, menu, dialog, start } = await plan()
  await start()
  const { pieces } = planned(source), one = pieces.find((p) => p.thread)!
  act(() => set(source, { threads: source.read().threads.map((t) => (t.id === one.thread ? { ...t, state: "done" as const } : t)), plans: [{ ...planned(source), pieces: [{ ...one, state: "done" }, { ...one, id: "later", thread: undefined, after: [one.id], state: "blocked" }] }] }))
  act(() => route.go({ area: "code", page: "chat", id: one.thread }))
  await pass()
  await menu("Chat options", "Delete…")
  expect(dialog()!.textContent).toContain("The tasks waiting for it won’t be told what it did.")
})

it("says a chat wasn't deleted when the link went while it was being stopped", async () => {
  const { source, pass, menu, press, thread } = await open("ship")
  const run = vi.spyOn(source, "run").mockImplementation(async () => { set(source, { offline: true }); return { unreached: true } })
  await menu("Goal options", "Stop and delete…")
  await press("Stop and delete")
  await act(() => vi.dynamicImportSettled())
  await pass()
  expect(run.mock.calls.map(([c]) => c.type)).toEqual(["stop"])
  expect(thread("ship")).toBeTruthy()
  expect(document.body.textContent).toContain("“Get reconnecting solid before Friday” wasn’t deleted, because Remy isn’t connected.")
})

it("lists every project with its menu, and goes back to the goal when one agent's chat is deleted", async () => {
  const { source, route, pass, menu, write, press } = await open("reconnect-logs")
  const groups = [...document.querySelectorAll("[aria-label=Create] section")].map((g) => [g.getAttribute("aria-label"), Boolean(g.querySelector("[aria-label='Project options']"))])
  expect(groups).toEqual(source.read().projects.map((p) => [p.name, true]))
  expect(source.read().threads.some((t) => t.project === "gaze")).toBe(false)
  await menu("Chat options", "Rename")
  await write("Read every log")
  await press("Save")
  expect(document.querySelector("main")!.textContent).toContain("Read every log")
  await menu("Chat options", "Delete")
  expect(route.read()).toEqual({ area: "code", page: "chat", id: "ship" })
  await press("Undo")
  await pass()
  expect(route.read()).toEqual({ area: "code", page: "chat", id: "reconnect-logs" })
})

it("puts away the old helpers of a goal with it, and leaves it where it is when they can't be looked up", async () => {
  const { source, route, menu, thread } = await open("retry")
  const helpers = vi.fn().mockRejectedValueOnce(new Error("gone"))
  Object.assign(source, { helpers })
  await menu("Goal options", "Archive")
  expect(thread("retry")).toBeDefined()
  expect(route.read()).toMatchObject({ id: "retry" })
  expect(document.body.textContent).toContain("wasn’t archived. Try again.")
  helpers.mockResolvedValueOnce(undefined)
  await menu("Goal options", "Archive")
  expect(helpers).toHaveBeenLastCalledWith("retry")
  expect(thread("retry")).toBeUndefined()
})

it("pins a goal above the others, and puts one away until he brings it back", async () => {
  const { route, menu, press, thread } = await open("retry")
  const goals = (label: string) => [...document.querySelectorAll(`[aria-label="${label}"] [title]`)].map((e) => e.getAttribute("title"))
  await menu("Goal options", "Pin")
  expect(thread("retry")!.pinned).toBe(true)
  expect(goals("Pinned")).toContain("Retry a failed upload once")
  expect(goals("remy")).not.toContain("Retry a failed upload once")
  await menu("Goal options", "Archive")
  expect(thread("retry")).toBeUndefined()
  expect(route.read()).toEqual({ area: "code" })
  await press("Archived")
  expect(goals("Archived").concat([...document.querySelectorAll("ul[aria-label=Archived] li")].map((l) => l.getAttribute("title")))).toContain("Retry a failed upload once")
  await press("Bring back")
  expect(thread("retry")!.pinned).toBe(true)
})
