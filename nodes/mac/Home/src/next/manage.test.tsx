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

it("renames a chat, and keeps his words open when that is refused", async () => {
  const { source, errors, menu, write, press, dialog, thread } = await open("folders")
  await menu("Chat options", "Rename")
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
  await menu("Chat options", "Rename")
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
  await menu("Chat options", "Delete")
  expect([shown(), Boolean(thread("folders"))]).toEqual([false, true])
  expect(route.read()).toEqual({ area: "code" })
  await press("Undo")
  expect(shown()).toBe(true)
  expect(route.read()).toEqual(place)
  await pass(10_000)
  expect(thread("folders")).toBeTruthy()
  await menu("Chat options", "Delete")
  await pass(5_000)
  expect(thread("folders")).toBeTruthy()
  await pass(1_500)
  expect(thread("folders")).toBeUndefined()
})

it("takes back the newest delete with ⌘Z, and leaves a field's own undo alone", async () => {
  const { store, pass, route, menu } = await open("folders")
  const shown = (id: string) => store.read().threads.some((t) => t.id === id)
  const undo = (on: Element = document.body) => act(async () => { on.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true, bubbles: true, cancelable: true })) })
  const other = store.read().threads.find((t) => t.id !== "folders" && !live(t.state) && !store.read().threads.some((c) => c.parent === t.id))!
  await menu("Chat options", "Delete")
  act(() => route.go(threadPlace(other)))
  await pass()
  await menu("Chat options", "Delete")
  expect([shown("folders"), shown(other.id)]).toEqual([false, false])
  await undo(document.body.appendChild(document.createElement("input")))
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
  await menu("Chat options", "Stop and delete…")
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
  await menu("Chat options", "Stop and delete…")
  expect(dialog()!.textContent).toContain("Get reconnecting solid before Friday")
  expect(dialog()!.textContent).toContain("The chats it started are deleted too.")
  await press("Cancel")
  expect(run).not.toHaveBeenCalled()
  await menu("Chat options", "Stop and delete…")
  await press("Stop and delete")
  expect(run.mock.calls.map(([c]) => c.type)).toEqual(["stop", "thread.delete"])
  await pass(7_000)
  expect(["ship", "reconnect", "reconnect-ui", "reconnect-logs"].filter(thread)).toEqual([])
  expect(errors).toEqual([])
})

it("deletes nothing when what is going can't be stopped", async () => {
  const { source, menu, press, thread } = await open("ship")
  const run = vi.spyOn(source, "run").mockResolvedValue({ unconfirmed: ["ship"] })
  await menu("Chat options", "Stop and delete…")
  await press("Stop and delete")
  expect(run.mock.calls.map(([c]) => c.type)).toEqual(["stop"])
  expect(thread("ship")).toBeTruthy()
})

it("offers Delete only where the brain can, and nothing while offline", async () => {
  const old = await open("folders", { deletes: false })
  await old.menu("Chat options")
  expect(old.items()).toEqual(["Rename"])
  act(() => root!.unmount())
  document.body.innerHTML = ""
  const away = await open("folders", { offline: true })
  await away.menu("Chat options")
  expect([...document.querySelectorAll("[role=menuitem]")].map((i) => i.hasAttribute("data-disabled"))).toEqual([true, true])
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
