// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import { TooltipProvider } from "@/components/ui/tooltip"
import { RemyProvider } from "@/state"
import { Refused } from "@/work/core"
import { UNSURE } from "@/work/refused"
import { MockWork } from "@/work/mock"
import type { Command, Plan, PlanPiece, Thread, Work } from "@/work/model"
import { WorkProvider, WorkStore } from "@/work/store"
import { projectChoice } from "../nav"
import { Route, type Place } from "../route"
import { Create } from "./goal/page"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate
Element.prototype.scrollIntoView = () => {}
let root: Root | undefined
let source: MockWork
beforeEach(() => { source = new MockWork("live") })
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ""; projectChoice.set(""); localStorage.clear(); delete window.remyHomeKey; source.dispose() })

const piece = (id: string, more: Partial<PlanPiece> = {}): PlanPiece => ({ id, title: "Task " + id, text: "Do " + id, agent: "remy", runner: "brain", after: [], ...more })
const plan = (more: Partial<Plan> = {}): Plan => ({ id: "pln", at: 1, title: "Launch it", goal: "Launch it", project: "remy", state: "ready", pieces: [piece("a"), piece("b"), piece("c", { after: ["a", "b"] })], ...more })
const task = (id: string, more: Partial<Thread> = {}): Thread => ({ id, title: "Task " + id, agent: "remy", at: 1, state: "running", project: "remy", run: "run-" + id, ...more })
const pc = { id: "pc", name: "Studio PC", kind: "pc" as const, online: true }

async function open(change: Partial<Work>, place: Place = { area: "code", page: "goal", id: "pln" }) {
  let tell = () => {}
  const subscribe = source.subscribe
  source.subscribe = (listener) => { tell = listener; return subscribe(listener) }
  let shown: Work = { ...source.read(), requests: [], threads: [], plans: [], ...change }
  vi.spyOn(source, "read").mockImplementation(() => shown)
  const now = (change: Partial<Work>) => act(async () => { shown = { ...shown, ...change }; tell() })
  const run = vi.spyOn(source, "run").mockResolvedValue({ id: "made" })
  const client = new RemyClient({ send: vi.fn(), subscribe: () => () => {} })
  const store = new WorkStore(source)
  const el = document.body.appendChild(document.createElement("div"))
  root = createRoot(el)
  await act(async () => root!.render(<TooltipProvider><RemyProvider client={client}><WorkProvider store={store}><Create route={new Route(place)} /></WorkProvider></RemyProvider></TooltipProvider>))
  const all = <T extends HTMLElement>(tag: string, name: string) => [...document.querySelectorAll<T>(tag)].filter((b) => (b.getAttribute("aria-label") ?? b.textContent!.trim()) === name)
  const button = (name: string) => all<HTMLButtonElement>("button", name)[0]
  const press = (name: string) => act(async () => button(name).click())
  const type = (field: HTMLElement, text: string) => act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, text)
    field.dispatchEvent(new Event("input", { bubbles: true }))
  })
  const leave = (field: HTMLElement) => act(async () => { field.dispatchEvent(new FocusEvent("focusout", { bubbles: true })) })
  const sent = () => run.mock.calls.map(([command]) => command as Command)
  const rows = () => [...document.querySelectorAll("aside li[data-row]")].map((li) => li.textContent)
  return { el, run, now, all, button, press, type, leave, sent, rows }
}

const connected = (): Partial<Work> => ({
  manualPlans: true,
  coders: ["Desk", "Studio"].map((name) => ({ id: name, name, kind: "mac" as const, online: true })),
  projects: source.read().projects.map((p) => ({ ...p, folders: ["Desk", "Studio"].map((runner) => ({ runner, name: p.name, folder: p.id })) })),
  subscription: { macs: ["Desk", "Studio"], offers: { Desk: [{ folder: "remy" }, { folder: "site" }], Studio: [{ folder: "remy" }] } },
})
const gated = { subscription: { problem: "Reconnect to Remy.", macs: [] } }
const choose = (name: string) => act(async () => {
  const item = document.querySelector<HTMLElement>(`[role="option"] span[title="${name}"]`)!
  item.click()
})

it("keeps the form and its unanswered press through setup, without sending on reconnect", async () => {
  const { el, now, press, type, run, sent, button } = await open(connected(), { area: "code" })
  const fields = () => el.querySelectorAll<HTMLTextAreaElement>('section[aria-label="Team plan"] textarea')
  await press("Plan a team")
  await type(fields()[0], "Launch it")
  await type(fields()[1], "Test it")
  await press("Desk")
  await choose("Studio")
  const reconnect = async () => {
    await now(gated)
    expect(el.textContent).toContain("Reconnect to Remy.")
    expect(fields()).toHaveLength(0)
    expect(button("Save draft")).toBeUndefined()
    await now(connected())
    expect([...fields()].map((f) => f.value)).toEqual(["Launch it", "Test it"])
    expect(button("Studio")).toBeDefined()
  }
  await reconnect()
  expect(sent()).toEqual([])
  run.mockRejectedValue(new Error("No answer."))
  await press("Save draft")
  await reconnect()
  expect(sent()).toHaveLength(1)
  await press("Save draft")
  expect(sent()[0]).toMatchObject({ type: "plan.manual", goal: "Launch it", project: "remy", key: expect.any(String), pieces: [{ text: "Test it", runner: "Studio" }] })
  expect(sent()[1]).toEqual(sent()[0])
  await type(fields()[1], "Test again")
  await press("Save draft")
  expect(sent()[2]).not.toMatchObject({ key: (sent()[0] as { key: string }).key })
})

it("leaves the first task and retry key behind on a project or home change, even with a late answer", async () => {
  const { el, press, type, run, now, sent } = await open(connected(), { area: "code" })
  const write = async () => {
    await press("Plan a team")
    const fields = el.querySelectorAll<HTMLTextAreaElement>('section[aria-label="Team plan"] textarea')
    expect([...fields].map((f) => f.value)).toEqual(["", ""])
    await type(fields[0], "Ship it")
    await type(fields[1], "Check it")
    await press("Save draft")
  }
  run.mockRejectedValueOnce(new Error("No answer."))
  await write()
  await now(gated)
  act(() => projectChoice.set("site"))
  await now(connected())
  let finish!: (answer: { id: string }) => void
  run.mockImplementationOnce(() => new Promise<{ id: string }>((resolve) => { finish = resolve }))
  await write()
  expect(sent().map((c) => c.type === "plan.manual" && c.project)).toEqual(["remy", "site"])
  Object.assign(source, { generation: 1 })
  await now(connected())
  await act(async () => finish({ id: "old" }))
  run.mockRejectedValueOnce(new Error("No answer."))
  await write()
  expect(new Set(sent().map((c) => c.type === "plan.manual" && c.key)).size).toBe(3)
})

const broken = () => plan({ revision: 4, pieces: [
  piece("a", { agent: "deleted", runner: "Desk" }),
  piece("b", { runner: "gone" }),
  piece("c", { runner: "Desk", after: ["a", "b"] }),
] })

it("repairs two assignments together, keeps them on failure and only starts the reviewed revision", async () => {
  const { el, now, press, sent, run, button, type, leave, all } = await open({ ...connected(), plans: [broken()] })
  expect(button("Start 3 tasks").disabled).toBe(true)
  await press("Done by Someone")
  await choose("Remy")
  expect(button("Save changes").disabled).toBe(true)
  expect(button("Start 3 tasks")).toBeUndefined()
  const first = all<HTMLInputElement>("input", "Task")[0]
  await type(first, "Inspect")
  await leave(first)
  await press("Runs on no computer")
  await choose("Studio")
  expect(sent()).toEqual([])
  await now(gated)
  expect(button("Save changes").disabled).toBe(true)
  await now(connected())
  expect(sent()).toEqual([])
  run.mockRejectedValueOnce(new Error("Not saved."))
  await press("Save changes")
  expect(el.textContent).toContain("Not saved.")
  expect(button("Runs on Studio")).toBeDefined()
  expect(button("Start 3 tasks")).toBeUndefined()
  const pieces = [piece("a", { runner: "Desk", title: "Inspect" }), piece("b", { runner: "Studio" }), broken().pieces[2]]
  const update = { type: "plan.update", expect: 4, plan: "pln", was: broken().pieces, pieces }
  expect(sent()).toEqual([update])
  await press("Save changes")
  await now({ plans: [plan({ pieces, revision: 5 })] })
  expect(sent()).toEqual([update, update])
  await press("Start 3 tasks")
  expect(sent()[2]).toEqual({ type: "plan.start", expect: 5, plan: "pln", pieces })
})

it("rejects stale repairs even with identical pieces, then removes both tasks and their dependencies together", async () => {
  const { el, now, press, sent, button } = await open({ ...connected(), plans: [broken()] })
  await press("Remove Task a")
  await press("Remove Task b")
  expect(button("Save changes").disabled).toBe(false)
  await now({ plans: [{ ...broken(), revision: 6 }] })
  expect(el.textContent).toContain("changed elsewhere")
  expect(button("Save changes").disabled).toBe(true)
  expect(button("Start 1 task")).toBeUndefined()
  await press("Reset tasks")
  await press("Remove Task b")
  await press("Remove Task a")
  expect(sent()).toEqual([])
  await press("Save changes")
  expect(sent()).toEqual([{ type: "plan.update", plan: "pln", was: broken().pieces, expect: 6, pieces: [piece("c", { runner: "Desk" })] }])
})

it("shows an unconfirmed manual save after a drop and uses the original press only on explicit retry", async () => {
  const { el, press, type, run, now, sent } = await open(connected(), { area: "code" })
  await press("Plan a team")
  const fields = el.querySelectorAll<HTMLTextAreaElement>('section[aria-label="Team plan"] textarea')
  await type(fields[0], "Ship it")
  await type(fields[1], "Build it")
  let lose!: () => void
  run.mockImplementationOnce(() => new Promise<never>((_, reject) => { lose = () => reject(new Refused(UNSURE)) }))
  await press("Save draft")
  await now(gated)
  await act(async () => lose())
  await now(connected())
  expect(el.textContent).toContain("Save not confirmed")
  expect(sent()).toHaveLength(1)
  await press("Save draft")
  expect(sent()[1]).toEqual(sent()[0])
})

it("offers review instead of a false conflict when sync brings back the unanswered repairs", async () => {
  const { el, now, press, sent, run, button } = await open({ ...connected(), plans: [broken()] })
  await press("Remove Task a")
  await press("Remove Task b")
  run.mockRejectedValueOnce(new Refused(UNSURE))
  await press("Save changes")
  expect(el.textContent).toContain(UNSURE)
  const pieces = [piece("c", { runner: "Desk" })]
  await now({ plans: [plan({ pieces, revision: 5 })] })
  expect(el.textContent).toContain("matches your changes")
  expect(el.textContent).not.toContain(UNSURE)
  expect(el.textContent).not.toContain("changed elsewhere")
  expect(button("Start 1 task")).toBeUndefined()
  expect(button("Save changes")).toBeUndefined()
  await press("Review saved plan")
  expect(sent()).toHaveLength(1)
  expect(button("Start 1 task").disabled).toBe(false)
})

it("sends a goal the brain didn't answer again as the same press, and keeps his words until it is there", async () => {
  const { press, type, all, run, sent, button } = await open({}, { area: "code" })
  const goal = () => all<HTMLTextAreaElement>("textarea", "Goal")[0]
  expect(button("Send").disabled).toBe(true)
  await type(goal(), "Launch it")
  run.mockRejectedValueOnce(new Error("Remy didn’t answer."))
  await press("Send")
  expect(goal().value).toBe("Launch it")
  run.mockRejectedValueOnce(new Refused("No.", "invalid"))
  await press("Send")
  expect(sent()[0]).toEqual({ type: "plan.create", project: "remy", goal: "Launch it", key: expect.any(String) })
  expect(sent()[1]).toEqual(sent()[0])
  await press("Send")
  expect((sent()[2] as { key: string }).key).not.toBe((sent()[0] as { key: string }).key)
  expect(all("button", "New goal")).toHaveLength(1)
})

it("starts exactly the pieces on screen, and only when he presses", async () => {
  const { el, press, sent, button, now } = await open({ plans: [plan({ state: "drafting", pieces: [] })] })
  expect(el.textContent).toContain("Remy is writing it")
  await now({ plans: [plan()] })
  expect(sent()).toEqual([])
  expect(el.textContent).toContain("First · at the same time")
  await press("Start 3 tasks")
  expect(sent()).toEqual([{ type: "plan.start", plan: "pln", pieces: plan().pieces }])
  await now({ offline: true })
  expect(button("Start 3 tasks").disabled).toBe(true)
})

it("keeps words that couldn't be saved in their field, and starts nothing without them", async () => {
  const { all, type, leave, run, button, press, sent } = await open({ plans: [plan()] })
  const title = () => all<HTMLInputElement>("input", "Task")[0]
  run.mockRejectedValueOnce(new Error("Remy didn’t answer."))
  await type(title(), "Better words")
  await leave(title())
  expect(title().value).toBe("Better words")
  expect(button("Start 3 tasks")).toBeUndefined()
  await press("Save changes")
  const better = plan().pieces.map((p) => (p.id === "a" ? { ...p, title: "Better words" } : p))
  expect(sent()).toEqual([0, 1].map(() => ({ type: "plan.update", plan: "pln", pieces: better, was: plan().pieces })))
  expect(button("Start 3 tasks")).toBeDefined()
})

it("takes in a task he typed and hasn't added before it starts", async () => {
  const { all, type, button, press, sent } = await open({ plans: [plan()] })
  const field = () => all<HTMLInputElement>("input", "Add a task")[0]
  await type(field(), "Leave the database alone")
  expect(button("Start 3 tasks")).toBeUndefined()
  await press("Add this task")
  expect(sent()).toMatchObject([{ type: "plan.update", plan: "pln", pieces: [{}, {}, {}, { title: "Leave the database alone" }] }])
  expect(field().value).toBe("")
  expect(button("Start 3 tasks")).toBeDefined()
})

it("doesn't start while he is writing a change to the plan", async () => {
  const { el, all, type, button } = await open({ plans: [plan()] })
  const box = all<HTMLTextAreaElement>("textarea", "Change the plan")[0]
  await type(box, "Leave the database alone")
  expect(button("Start 3 tasks").disabled).toBe(true)
  expect(el.textContent).toContain("Send or clear the change you’re writing first")
  await type(box, "")
  expect(button("Start 3 tasks").disabled).toBe(false)
})

it("doesn't write a plan again without the change he is writing", async () => {
  const { el, all, type, button } = await open({ plans: [plan({ state: "failed", reason: "It stopped." })] })
  const box = all<HTMLTextAreaElement>("textarea", "Change the plan")[0]
  await type(box, "Leave the database alone")
  expect(button("Try again").disabled).toBe(true)
  expect(el.textContent).toContain("Send or clear the change you’re writing first")
  await type(box, "")
  expect(button("Try again").disabled).toBe(false)
})

it("never saves his words over someone else's in the same field without his say", async () => {
  const { el, all, type, leave, now, press, sent, button } = await open({ plans: [plan()] })
  const title = () => all<HTMLInputElement>("input", "Task")[0]
  const theirs = [piece("a", { title: "Theirs" }), piece("b"), piece("c", { after: ["a", "b"] })]
  await type(title(), "Mine")
  await now({ plans: [plan({ pieces: theirs })] })
  expect(title().value).toBe("Mine")
  expect(el.textContent).toContain("Changed meanwhile: Theirs")
  await leave(title())
  expect(sent()).toEqual([])
  expect(button("Start 3 tasks")).toBeUndefined()
  await press("Save changes")
  expect(sent()).toEqual([{ type: "plan.update", plan: "pln", pieces: theirs.map((p) => (p.id === "a" ? { ...p, title: "Mine" } : p)), was: theirs }])
})

it("takes what someone else wrote when he says so", async () => {
  const { all, type, now, press, sent, button } = await open({ plans: [plan()] })
  await type(all<HTMLInputElement>("input", "Task")[0], "Mine")
  await now({ plans: [plan({ pieces: [piece("a", { title: "Theirs" }), piece("b"), piece("c", { after: ["a", "b"] })] })] })
  await press("Use this")
  expect(all<HTMLInputElement>("input", "Task")[0].value).toBe("Theirs")
  expect(sent()).toEqual([])
  expect(button("Start 3 tasks")).toBeDefined()
})

it("doesn't start while words in a field aren't saved, even if the field was switched off under him", async () => {
  const { all, type, now, button } = await open({ plans: [plan()] })
  await type(all<HTMLInputElement>("input", "Task")[0], "Mine")
  await now({ offline: true })
  await now({ offline: false })
  expect(button("Start 3 tasks")).toBeUndefined()
  expect(button("Save changes")).toBeDefined()
})

it("shows what each agent will be told before he starts it", async () => {
  const { el } = await open({ plans: [plan()] })
  expect([...el.querySelectorAll<HTMLTextAreaElement>("aside[aria-label='Plan'] li textarea")].map((field) => field.value)).toEqual(plan().pieces.map(({ text }) => text))
})

it("starts nothing on the second click of a double click", async () => {
  const { button, sent } = await open({ plans: [plan()] })
  await act(async () => { button("Start 3 tasks").dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 2 })) })
  expect(sent()).toEqual([])
})

it("keeps his unsaved words when their task leaves the plan, until he dismisses them", async () => {
  const { el, all, type, now, press } = await open({ plans: [plan()] })
  await type(all<HTMLInputElement>("input", "Task")[0], "Mine")
  await now({ plans: [plan({ pieces: [piece("b"), piece("c", { after: ["b"] })] })] })
  expect(el.textContent).toContain("its task is gone: Mine")
  await press("Dismiss")
  expect(el.textContent).not.toContain("Mine")
})

it("counts tasks of different steps that can be going at once", async () => {
  const on = (id: string, after: string[] = []) => piece(id, { runner: "pc", after })
  const coders = [{ ...pc, folders: { [source.read().projects[0].id]: "f1" } } as Work["coders"][number]]
  const { el, now } = await open({ plans: [plan({ pieces: [on("x"), on("a"), on("b", ["a"]), on("c", ["a"])] })], coders, parallel: { pc: 2 } })
  expect(el.textContent).toContain("Studio PC does 2 at a time, so some may wait their turn")
  await now({ plans: [plan({ pieces: [on("a"), on("b", ["a"]), on("c", ["a"])] })] })
  expect(el.textContent).not.toContain("at a time")
})

it("takes a piece out of what waits for it", async () => {
  const { press, sent } = await open({ plans: [plan()] })
  await press("Remove Task a")
  expect(sent()).toEqual([{ type: "plan.update", plan: "pln", pieces: [piece("b"), piece("c", { after: ["b"] })], was: plan().pieces }])
})

it("says when a computer can't take it all at once, counting only what holds a place there", async () => {
  const pieces = [piece("a", { runner: "pc" }), piece("b", { runner: "pc" })]
  const projects = source.read().projects, folders = { [projects[0].id]: "f1" }
  const { el, now } = await open({ plans: [plan({ pieces })], coders: [{ ...pc, folders } as Work["coders"][number]], parallel: { pc: 2 }, threads: [task("x", { runner_id: "pc", state: "needs_you" })] })
  expect(el.textContent).not.toContain("at a time")
  await now({ threads: [task("x", { runner_id: "pc" })] })
  expect(el.textContent).toContain("Studio PC does 2 at a time and has 1 going, so some may wait their turn")
  await now({ coders: [{ ...pc, folders, online: false } as Work["coders"][number]] })
  expect(el.textContent).toContain("Studio PC is offline, so its tasks wait")
})

it("shows what each started piece does and what blocks the rest, once, and starts a blocked one only by his press", async () => {
  const pieces = [piece("a", { state: "failed", reason: "Tests failed.", thread: "ta" }), piece("b", { state: "going", thread: "tb" }), piece("c", { after: ["a", "b"], state: "blocked", reason: "“Task a” failed." }), piece("d", { after: ["b"], state: "waiting" })]
  const { el, rows, press, sent, all } = await open({ plans: [plan({ state: "started", pieces, thread: "wrote" })], threads: [task("wrote", { title: "Plan: Launch it", state: "done", run: undefined }), task("ta", { title: "Task a", state: "failed", run: undefined }), task("tb", { title: "Task b", step: "Reading" })] })
  await act(async () => all("button", "Tasks4")[0].click())
  expect(rows()).toEqual(["Task bRemy", "Task aTests failed.Remy", "Task c“Task a” failed.RemyStart anyway", "Task dAfter Task bRemy"])
  expect(el.textContent).toContain("0 of 4 done")
  expect(document.querySelectorAll("article")).toHaveLength(0)
  expect(el.textContent).not.toContain("Plan: Launch it")
  expect(all("button", "Close plan")).toHaveLength(0)
  expect(sent()).toEqual([])
  await press("Start anyway")
  expect(sent()).toEqual([{ type: "plan.go", plan: "pln", piece: "c" }])
})

it("adds the repository a plan needs before it can start", async () => {
  const pieces = [piece("a", { runner: "pc" }), piece("b")]
  const { el, all, button, press, type, sent, now } = await open({ plans: [plan({ project: "shed", pieces })], coders: [pc], projects: [{ id: "shed", name: "Garden shed", key: "SHED", repos: [], branch: "main" }] })
  expect(all("button", "Runs on Studio PC")[0].textContent).toBe("Needs a repository")
  expect(button("Start 2 tasks").disabled).toBe(true)
  await press("Add a repository")
  await type(all("input", "Repository")[0], "HunchoBarney/shed")
  await press("Add")
  expect(sent()).toEqual([{ type: "project.repo", project: "shed", repo: "HunchoBarney/shed" }])
  await now({ projects: [{ id: "shed", name: "Garden shed", key: "SHED", repos: [{ repo: "HunchoBarney/shed" }], repo: "HunchoBarney/shed", branch: "main" }] })
  expect(all("button", "Runs on Studio PC")[0].textContent).toBe("Studio PC")
  expect(el.querySelector("[aria-label=Repositories]:is(section)")).toBeNull()
  expect(button("Start 2 tasks").disabled).toBe(false)
})

it("keeps a repository that was turned down in its field, and offers none for a computer that is gone", async () => {
  const shed = { id: "shed", name: "Garden shed", key: "SHED", repos: [], branch: "main" }
  const { all, press, type, run, now } = await open({ plans: [plan({ project: "shed", pieces: [piece("a", { runner: "pc" })] })], coders: [pc], projects: [shed] })
  run.mockRejectedValue(new Refused("GitHub said no."))
  await press("Add a repository")
  await type(all("input", "Repository")[0], "him/shed")
  await press("Add")
  expect(all<HTMLInputElement>("input", "Repository")[0].value).toBe("him/shed")
  await type(all("input", "Repository")[0], "")
  expect(all("input", "Repository")).toHaveLength(1)
  await now({ coders: [] })
  expect(all("button", "Runs on no computer")[0].textContent).toBe("Choose a computer")
  expect(all("section", "Repositories")).toHaveLength(0)
})

it("isn't offered by a brain that can't", async () => {
  const { all, now } = await open({ plans: undefined }, { area: "code" })
  expect(all("textarea", "Goal")).toHaveLength(0)
  expect(document.querySelectorAll("textarea[aria-label^='Ask ']")).toHaveLength(1)
  await now({ plans: [] })
  expect(all("textarea", "Goal")).toHaveLength(1)
})

it("brings back a goal and changes to a plan he hadn't sent when the window closed", async () => {
  window.remyHomeKey = "home-a"
  const again = async (change: Partial<Work>) => { act(() => root?.unmount()); document.body.innerHTML = ""; source.dispose(); source = new MockWork("live"); return open(change, change.plans ? undefined : { area: "code" }) }
  const first = await open({}, { area: "code" })
  await first.type(first.all("textarea", "Goal")[0], "Launch it")
  first.run.mockReturnValueOnce(new Promise(() => {}))
  await first.press("Send")
  const next = await again({})
  expect(next.all<HTMLTextAreaElement>("textarea", "Goal")[0].value).toBe("Launch it")
  expect(next.sent()).toEqual([])
  await next.press("Send")
  expect(next.sent()).toEqual(first.sent())
  const plans = [plan({ id: "other" }), plan()]
  const third = await again({ plans })
  expect(third.all("textarea", "Goal")).toEqual([])
  await third.type(third.all("input", "Task").at(-1)!, "Say it better")
  const last = await again({ plans })
  expect(last.all<HTMLInputElement>("input", "Task").at(-1)!.value).toBe("Say it better")
  expect(last.sent()).toEqual([])
  expect(last.button("Save changes")).toBeTruthy()
})
