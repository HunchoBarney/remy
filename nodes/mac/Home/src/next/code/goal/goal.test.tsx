// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import { TooltipProvider } from "@/components/ui/tooltip"
import { RemyProvider } from "@/state"
import { Refused } from "@/work/core"
import { MockWork } from "@/work/mock"
import type { Command, Entry, Plan, Request, Thread, Told, Work } from "@/work/model"
import { WorkProvider, WorkStore, type ArchiveHistory, type WorkSource } from "@/work/store"
import { projectChoice } from "../../nav"
import { Route, type Place } from "../../route"
import { agentRows, conversation, goalsOf, sideOpen } from "./goals"
import { GoalSide } from "./side"
import { Create } from "./page"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate
Element.prototype.hasPointerCapture = () => false
Element.prototype.scrollIntoView = () => {}
let root: Root | undefined
let source: MockWork
beforeEach(() => { source = new MockWork("live") })
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ""; localStorage.clear(); delete window.remyHomeKey; projectChoice.set(""); sideOpen.set(true); source.dispose() })

const bots = ["patch", "scout", "juno", "atlas", "pixel"]
const task = (id: string, more: Partial<Thread> = {}): Thread => ({ id, title: "Task " + id, agent: "patch", at: 1, state: "running", project: "remy", run: "run-" + id, ...more })
/** A started plan with one task for each of these, so everything typed beside it goes to the team. */
const planOf = (threads: Thread[], more: Partial<Plan> = {}): Plan => ({ id: "pln", at: 1, title: "Launch it", goal: "Launch it", project: "remy", state: "started", pieces: threads.map((t) => ({ id: t.id, title: t.title, text: t.title, agent: t.agent, runner: "brain", after: [], state: "going", thread: t.id })), ...more })
const question = (thread: string, more: Partial<Request> = {}): Request => ({ id: "ask-" + thread, agent: "patch", kind: "question", title: "Which one for " + thread + "?", yes: "Answer", at: 1, thread, questions: [{ id: "q", text: "Which one for " + thread + "?", options: ["This", "That"] }], ...more }) as Request

async function open(threads: Thread[], change: Partial<Work> = {}, place: Place = { area: "code", page: "goal", id: "pln" }, sidebar = false) {
  let tell = () => {}
  const subscribe = source.subscribe
  source.subscribe = (listener) => { tell = listener; return subscribe(listener) }
  let shown: Work = { ...source.read(), requests: [], threads, plans: [planOf(threads.filter((t) => t.project === "remy"))], tells: true, told: [], ...change }
  vi.spyOn(source, "read").mockImplementation(() => shown)
  const now = (change: Partial<Work>) => act(async () => { shown = { ...shown, ...change }; tell() })
  const run = vi.spyOn(source, "run").mockResolvedValue({ id: "ins" })
  const client = new RemyClient({ send: vi.fn(), subscribe: () => () => {} })
  const route = new Route(place)
  const el = document.body.appendChild(document.createElement("div"))
  root = createRoot(el)
  await act(async () => root!.render(<TooltipProvider><RemyProvider client={client}><WorkProvider store={new WorkStore(source)}>{sidebar && <GoalSide route={route} native={false} />}<Create route={route} /></WorkProvider></RemyProvider></TooltipProvider>))
  const name = (b: Element) => b.getAttribute("aria-label") ?? b.textContent!.trim()
  const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => name(b) === label)
  const press = (label: string) => act(async () => button(label)!.click())
  const box = () => document.querySelector<HTMLTextAreaElement>("textarea[aria-label='Message']")!
  const type = (text: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box(), text)
    box().dispatchEvent(new Event("input", { bubbles: true }))
  })
  const choices = () => [...document.querySelectorAll<HTMLElement>("[role=menuitemcheckbox]")]
  const openTo = () => act(async () => { document.querySelector("[title='Who gets it']")!.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 })) })
  const pick = (...names: string[]) => act(async () => { for (const one of names) choices().find((c) => c.textContent === one)!.click() })
  const answer = () => document.querySelector<HTMLInputElement>("section[aria-label='Needs you'] input")!
  const fill = (text: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(answer(), text)
    answer().dispatchEvent(new Event("input", { bubbles: true }))
  })
  const rows = (list: string) => [...(document.querySelector(`ul[aria-label='${list}']`)?.querySelectorAll("li") ?? [])].map((li) => li.textContent)
  const sent = () => run.mock.calls.map(([command]) => command as Command)
  return { el, run, now, button, press, type, box, choices, openTo, pick, rows, sent, route, answer, fill }
}
const team = () => bots.slice(0, 3).map((agent, i) => task("abc"[i], { agent }))

it("sends his words to everyone at work on the plan, once", async () => {
  const { type, press, sent, box } = await open([...team(), task("asks", { agent: "atlas", state: "needs_you" }), task("site", { project: "site" })])
  expect(box().placeholder).toBe("Message everyone at work")
  await type("Use the new names")
  await press("Send")
  expect(sent()).toEqual([{ type: "tell", project: "remy", runs: ["run-a", "run-b", "run-c"], text: "Use the new names", key: expect.any(String) }])
  expect(box().value).toBe("")
})

it("sends to exactly those he picked, and leaves out what changed since, saying why", async () => {
  const { openTo, pick, choices, type, press, sent, now, el } = await open([...team(), task("stops", { agent: "atlas", stopping: true }), task("waits", { agent: "pixel", state: "queued", run: undefined })])
  await openTo()
  expect(choices().map((c) => c.textContent)).toEqual(["Everyone at work3", "Patch", "Scout", "Juno"])
  await pick("Patch", "Scout")
  const [a, b, c] = team()
  await now({ threads: [a, { ...b, run: "run-later" }, c] })
  expect(el.textContent).toContain("Won’t get it: Scout: on to other work now")
  await type("Use the new names")
  await press("Send")
  expect(sent()).toMatchObject([{ type: "tell", runs: ["run-a"] }])
})

it("sends a press the brain didn't answer again as the same press, and a refused one as a new one", async () => {
  const { type, press, sent, run, now, el, box } = await open(team())
  await type("Use the new names")
  run.mockRejectedValueOnce(new Error("Remy didn’t answer."))
  await press("Send")
  expect(box().value).toBe("Use the new names")
  expect(el.textContent).toContain("won’t reach anyone twice")
  const [a, b] = team()
  await now({ threads: [a, { ...b, state: "done", run: undefined }] })
  run.mockRejectedValueOnce(new Refused("No.", "invalid"))
  await press("Send again")
  expect(sent()[1]).toEqual(sent()[0])
  await press("Send")
  expect(sent()[2]).toMatchObject({ runs: ["run-a"] })
  expect((sent()[2] as { key: string }).key).not.toBe((sent()[0] as { key: string }).key)
})

it("shows who has it, who is still to get it and who missed it and why", async () => {
  const told: Told = { id: "ins", project: "remy", at: 2, text: "Use the new names", targets: [
    { run: "run-a", thread: "a", title: "Task a", state: "taken" },
    { run: "run-b", thread: "b", title: "Task b", state: "waiting" },
    { run: "run-c", thread: "c", title: "Task c", state: "missed", reason: "It had already finished." },
    { run: "run-d", thread: "d", title: "Task d", state: "waiting" },
    { run: "run-e", thread: "e", title: "Task e", state: "unconfirmed", reason: "Studio PC was removed." },
  ] }
  const [a, b, c] = team()
  const { rows, el } = await open([a, { ...b, runner_id: "pc" }, c, task("d", { agent: "atlas", stopping: true, run: undefined }), task("e", { agent: "pixel" })], { told: [told], coders: [{ id: "pc", name: "Studio PC", kind: "pc", online: false }] as Work["coders"] })
  expect(el.textContent).toContain("1 of 5 got it")
  expect(rows("Who got it")).toEqual(["Task aGot it", "Task bGoes when Studio PC is back online", "Task cDidn’t get it. It had already finished.", "Task dNot confirmed yet", "Task eCan’t tell if it got this. Studio PC was removed."])
})

it("identifies workers on identically named tasks only while their original runs match", async () => {
  const [patch, scout] = team().map((t) => ({ ...t, title: "Review" }))
  const one: Told = { id: "first", project: "remy", at: 1, text: "Check the headings", targets: [
    { thread: patch.id, run: patch.run!, title: "Review", state: "taken" },
    { thread: scout.id, run: scout.run!, title: "Review", state: "waiting" },
  ] }
  const projects = [{ id: "remy", name: "Northstar", key: "NS", repos: [], branch: "main" }]
  const { now, press, sent } = await open([patch, scout], { projects, told: [one] }, undefined, true)
  await press("Group messages")
  const details = document.querySelector<HTMLDetailsElement>('[role="dialog"][aria-label="Group messages"] details')!
  details.open = true
  const rows = () => [...details.querySelectorAll("li")].map((row) => [...row.children].slice(1).map((part) => part.textContent))
  const taken = ["Patch · Review", "Got it"], waiting = ["Scout · Review", "On its way"]
  expect(rows()).toEqual([taken, waiting])
  await now({ threads: [scout, patch], told: [{ ...one, targets: [...one.targets].reverse() }] })
  expect(rows()).toEqual([waiting, taken])
  await now({ threads: [scout, { ...patch, run: "next", agent: "juno" }] })
  expect(rows()).toEqual([waiting, ["Review", "Got it"]])
  await now({ threads: [{ ...scout, project: "elsewhere" }] })
  expect(rows()).toEqual([["Review", "Not confirmed yet"], ["Review", "Got it"]])
  expect(sent()).toEqual([])
})

it("keeps the project’s receipts by message and run, even while a new press waits", async () => {
  const [a, b, c] = team()
  const title = "Review https://example.com/workspaces/northstar/projects/quarterly-launch/docs/translated-headings"
  const one: Told = { id: "first", project: "remy", at: 1, text: "Check the headings", targets: [
    { thread: a.id, run: a.run!, title, state: "waiting" },
    { thread: b.id, run: b.run!, title: "Links", state: "waiting" },
    { thread: c.id, run: c.run!, title: "Guide", state: "waiting" },
  ] }
  const other = { ...one, project: "elsewhere", id: "else", text: "Another project" }
  const projects = [{ id: "remy", name: "Northstar", key: "NS", repos: [], branch: "main" }]
  const { el, run, now, press, type, sent, button } = await open(team(), { projects, told: [one, other] }, undefined, true)
  expect(el.textContent).not.toContain(other.text)
  await type("New instructions")
  run.mockReturnValueOnce(new Promise(() => {}))
  await press("Send")
  await press("Group messages")
  const panel = () => document.querySelector<HTMLElement>('[role="dialog"][aria-label="Group messages"]')
  const first = panel()!.querySelector("details")!
  first.open = true
  expect(first.textContent).toContain("On its way")
  expect(panel()!.textContent).not.toContain(other.text)
  expect(panel()!.textContent).not.toContain("New instructions")
  await now({ offline: true })
  expect(first.textContent).not.toContain("On its way")
  const newer = { ...one, id: "second", at: 2, targets: [{ run: "gone", title: "", state: "missed" as const }] }
  await now({ offline: false, told: [newer, one], threads: [{ ...a, run: "next" }, { ...b, stopping: true }, { ...c, state: "done", run: undefined }] })
  expect(panel()!.querySelectorAll("details")[1]).toBe(first)
  expect(first.open).toBe(true)
  expect([...first.querySelectorAll("li")].map((row) => row.textContent)).toEqual([title + "Not confirmed yet", "LinksNot confirmed yet", "GuideNot confirmed yet"])
  await now({ told: [newer, { ...one, targets: [{ ...one.targets[0], state: "taken" }] }] })
  expect(first.textContent).toContain(title + "Got it")
  expect(first.querySelector("button")).toBeNull()
  await now({ tells: false })
  expect(panel()).toBeNull()
  expect(button("Group messages")).toBeUndefined()
  expect(el.textContent).not.toContain(one.text)
  await now({ tells: true, threads: [], plans: [], told: [newer] })
  await press("Group messages")
  expect(panel()!.textContent).toContain("A deleted task")
  await now({ projects: [] })
  expect(panel()).toBeNull()
  await now({ projects })
  expect(panel()).toBeNull()
  await press("Group messages")
  await now({ told: [] })
  expect(panel()).toBeNull()
  expect(sent()).toEqual([expect.objectContaining({ type: "tell", text: "New instructions" })])
})

it("asks him to pick when there are too many at work for one message", async () => {
  const { box, now, type, button } = await open(Array.from({ length: 25 }, (_, i) => task("n" + i)))
  expect(box().placeholder).toBe("Pick who gets it first")
  await type("Use the new names")
  expect(button("Send")!.disabled).toBe(true)
  await now({ tells: false })
  expect(box().placeholder).toBe("Open an agent to message it")
})

it("shows one question at a time, each agent once, and opens the one he presses", async () => {
  const threads = [task("a", { state: "needs_you" }), task("b", { agent: "scout", state: "needs_you" }), task("c", { agent: "juno", added: 3 })]
  const { el, press, route, button } = await open(threads, { requests: [question("a"), question("b", { agent: "scout" })] })
  const asks = () => el.querySelector("section[aria-label='Needs you']")!.textContent
  expect(asks()).toContain("1 of 2")
  expect(asks()).toContain("Which one for a?")
  expect(asks()).not.toContain("Which one for b?")
  await press("Next question")
  expect(asks()).toContain("Which one for b?")
  expect([...el.querySelectorAll("aside li[data-row]")].map((li) => li.textContent!.slice(0, 5))).toEqual(["Patch", "Scout", "JunoT"])
  await act(async () => [...el.querySelectorAll<HTMLButtonElement>("aside li[data-row] button")][2].click())
  expect(route.read()).toEqual({ area: "code", page: "chat", id: "c" })
  expect(el.querySelector("h1")!.textContent).toBe("Task c")
  expect(el.querySelector("aside")!.getAttribute("aria-label")).toBe("Juno")
  expect(el.querySelector("textarea")!.placeholder).toBe("Message Juno")
  await press("All agents")
  expect(route.read()).toEqual({ area: "code", page: "goal", id: "pln" })
  expect(button("All agents")).toBeUndefined()
})

it("gives an agent with nothing to show the whole page, and doesn’t move it when that changes", async () => {
  const { el, press, route, button, now } = await open(team())
  await act(async () => route.go({ area: "code", page: "chat", id: "b" }))
  expect(el.querySelector("aside")).toBeNull()
  await now({ threads: source.read().threads.map((t) => (t.id === "b" ? { ...t, added: 12, removed: 4 } : t)) })
  expect(el.querySelector("aside")).toBeNull()
  expect(button("Show details")!.textContent).toBe("+12 −4")
  await press("Show details")
  expect(el.querySelector("aside")).not.toBeNull()
  await press("All agents")
  await act(async () => route.go({ area: "code", page: "chat", id: "b" }))
  expect(el.querySelector("aside")).not.toBeNull()
})

it("opens what an agent made beside it when that is known only once its conversation is here", async () => {
  const entries = vi.spyOn(source as WorkSource, "entries").mockReturnValue(undefined)
  const { el, route, now } = await open(team())
  await act(async () => route.go({ area: "code", page: "chat", id: "b" }))
  expect(el.querySelector("aside")).toBeNull()
  entries.mockReturnValue([])
  await now({ threads: source.read().threads.map((t) => (t.id === "b" ? { ...t, added: 12, removed: 4 } : t)) })
  expect(el.querySelector("aside")).not.toBeNull()
})

it("stops the whole team only after he says so twice, and one agent at once", async () => {
  const { press, sent, route, button } = await open(team())
  await press("Stop all")
  expect(sent()).toEqual([])
  await press("Stop")
  expect(sent().map((c) => c.type)).toEqual(["stop", "stop", "stop"])
  await act(async () => route.go({ area: "code", page: "chat", id: "b" }))
  await act(async () => button("Stop")!.click())
  expect(sent().at(-1)).toMatchObject({ type: "stop", thread: "b" })
})

it("puts every piece of work in one goal, and a lead that only talks beside its team", () => {
  const work: Work = { ...source.read(), plans: [planOf([task("p")], { thread: "wrote" })], requests: [], threads: [
    task("p"), task("wrote", { title: "Plan: Launch it" }),
    task("lead", { agent: "remy" }), task("one", { parent: "lead" }), task("two", { parent: "one" }), task("own", { parent: "lead", detached: true }),
    task("home", { project: undefined }), task("from-home", { parent: "home" }),
  ] }
  expect(goalsOf(work).map((g) => [g.id, g.team.map((t) => t.id)]).sort()).toEqual([["from-home", ["from-home"]], ["lead", ["lead", "one", "two"]], ["own", ["own"]], ["pln", ["p"]]])
})

it("names the tasks one bot does side by side, before and after they end", async () => {
  const mine = ["Write the list", "Book the cabin", "Plan the drive"].map((title, i) => task("abc"[i], { title, agent: "remy", started_at: 10 + i }))
  const { el, now } = await open(mine)
  const rows = () => [...el.querySelectorAll("aside li[data-row]")].map((li) => li.querySelector("[title]")!.textContent).sort()
  const lines = () => [...el.querySelectorAll("[role=log] p")].map((p) => p.textContent).filter((text) => /^(Started|Finished|Stopped|Couldn)/.test(text!))
  const all = ["Book the cabin", "Plan the drive", "Write the list"], named = "Write the list, Book the cabin and Plan the drive"
  expect(rows()).toEqual(all)
  for (const [state, verb] of [["done", "Finished"], ["stopped", "Stopped"], ["failed", "Couldn’t finish"]] as const) {
    await now({ threads: mine.map((t, i) => ({ ...t, state, run: undefined, at: 200_000 + i })) })
    expect(rows()).toEqual(all)
    expect(lines()).toEqual(["Started " + named, verb + " " + named])
  }
})

it("names each bot where it has one task, before and after they end, and that task in a folded line", async () => {
  const mine = ["patch", "scout", "juno", "atlas", "pixel", "remy", "rivet"].map((agent, i) => task("t" + i, { agent, started_at: 10 + i }))
  const { el, now } = await open(mine)
  const rows = () => [...el.querySelectorAll("aside li[data-row]")].map((li) => li.getAttribute("data-row")).sort()
  const named = mine.map((t) => t.agent).sort()
  expect(rows()).toEqual(named)
  await now({ threads: mine.map((t) => ({ ...t, state: "done" as const, run: undefined, at: 200_000 })) })
  expect(rows()).toEqual(named)
  const line = [...el.querySelectorAll("[role=log] details")].at(-1)!
  expect(line.querySelector("summary")!.textContent).toBe("Finished 7 tasks")
  expect(line.querySelector("li")!.textContent).toBe("Patch · Task t0")
})

it("shows a failed test independently of the finished Create task in list and board", async () => {
  const revision = "1".repeat(40)
  const tester = task("tester", { state: "done", run: undefined, verification: `Tests failed (exit 7) on ${revision}.` })
  const plan = planOf([tester])
  plan.pieces[0].state = "done"
  const { el, press, now } = await open([tester], { plans: [plan] })
  const row = () => el.querySelector<HTMLElement>('aside [data-row="tester"]')!
  await press("Tasks1")
  expect(row().textContent).toContain(tester.verification)
  await press("Board")
  expect(row().textContent).toContain(tester.verification)
  expect(row().closest("section")?.getAttribute("aria-label")).toBe("Done")
  await now({ threads: [{ ...tester, verification: "Checkout changed after testing. Tests not verified." }] })
  expect(row().textContent).toContain("Checkout changed after testing")
  expect(row().textContent).not.toContain("exit 7")
  await now({ threads: [{ ...tester, verification: "No test command configured." }] })
  expect(row().textContent).toContain("No test command configured.")
})

it("keeps every name, and the keyboard on its row, when he goes back to a task that ended while its bot does the next", async () => {
  const a = task("a", { state: "done", run: undefined, started_at: 10, at: 20 }), b = task("b", { started_at: 200_000 }), c = task("c", { agent: "scout", started_at: 11 })
  const plan = planOf([a, b, c])
  plan.pieces[0].state = "done"
  plan.pieces[1].after = ["a"]
  plan.pieces.push({ id: "z", title: "Publish it", text: "", agent: "juno", runner: "brain", after: ["b"], state: "waiting" }, { id: "y", title: "Announce it", text: "", agent: "patch", runner: "brain", after: ["z"], state: "waiting" })
  const { el, now, press } = await open([a, b, c], { plans: [plan] })
  const names = () => [...el.querySelectorAll("aside li[data-row]")].map((li) => li.querySelector("[title]")!.textContent).sort()
  const events = () => [...el.querySelectorAll("[role=log] p")].map((p) => p.textContent)
  const all = ["Publish it", "Task a", "Task b", "Task c"], before = events()
  expect(names()).toEqual(all)
  expect(before).toEqual(expect.arrayContaining(["Started Task a and Task c", "Finished Task a", "Started Task b"]))
  expect(el.querySelector("aside li[data-row=z]")!.textContent).toContain("Waiting to start")
  const row = el.querySelector<HTMLElement>("aside li[data-row=c] button")!
  row.focus()
  for (const again of [{ ...a, state: "running" as const, run: "again" }, a]) {
    await now({ threads: [again, b, c] })
    expect(names()).toEqual(all)
    expect(events()).toEqual(expect.arrayContaining(["Started Task a and Task c", "Started Task b"]))
    expect(document.activeElement).toBe(row)
  }
  await press("Tasks5")
  expect([...el.querySelectorAll("aside li, aside [data-row]")].find((r) => r.textContent!.startsWith("Publish it"))!.textContent).toContain("After Task b")
})

it("keeps the keyboard on a task he starts anyway, and gives a bot that only waits a line for what it does first", async () => {
  const a = task("a", { state: "failed", run: undefined }), b = task("b")
  const plan = planOf([a]), piece = (id: string, agent: string, state: "blocked" | "waiting" | "done", after: string[]) => ({ id, title: "Do " + id, text: "", agent, runner: "brain", after, state })
  plan.pieces[0].state = "failed"
  plan.pieces.push(piece("p", "patch", "blocked", ["a"]), piece("gone", "scout", "done", []), piece("later", "scout", "waiting", ["sooner"]), piece("sooner", "scout", "waiting", ["p"]))
  const { el, now } = await open([a], { plans: [plan] })
  const rows = () => [...el.querySelectorAll("aside li[data-row]")].map((li) => li.getAttribute("data-row")).sort()
  expect(rows()).toEqual([plan.pieces[0].id, "p", "sooner"].sort())
  const row = el.querySelector<HTMLElement>("aside li[data-row=p] button")!
  row.focus()
  await now({ threads: [a, b], plans: [{ ...plan, pieces: plan.pieces.map((one) => (one.id === "p" ? { ...one, state: "going" as const, thread: "b" } : one)) }] })
  expect(rows()).toEqual([plan.pieces[0].id, "p", "sooner"].sort())
  expect(el.querySelector("aside li[data-row=p]")!.textContent).toContain("Task b")
  expect(document.activeElement).toBe(row)
})

it("counts dozens of tasks as tasks, and names each one when he opens the line", async () => {
  const { el, route } = await open(Array.from({ length: 40 }, (_, i) => task("n" + i, { agent: "remy", state: "done", run: undefined, at: 50 })))
  const line = el.querySelector("[role=log] details")!
  expect(line.querySelector("summary")!.textContent).toBe("Finished 40 tasks")
  expect(line.querySelectorAll("li")).toHaveLength(40)
  await act(async () => line.querySelectorAll<HTMLButtonElement>("li button")[7].click())
  expect(route.read()).toEqual({ area: "code", page: "chat", id: "n7" })
})

it("says which of a bot's tasks asks him", async () => {
  const mine = [task("a", { agent: "remy", state: "needs_you" }), task("b", { agent: "remy" })]
  const { el } = await open(mine, { requests: [question("a", { agent: "remy" })] })
  expect(el.querySelector("section[aria-label='Needs you'] p")!.textContent).toBe("Remy needs you · Task a")
})

it("keeps a goal nothing changed in, so only the row that changed redraws", () => {
  const one = task("one"), two = task("two"), work: Work = { ...source.read(), plans: [], requests: [], threads: [one, two] }
  const [first, second] = goalsOf(work)
  expect(goalsOf({ ...work, activity: [] } as Work)).toBe(goalsOf(work))
  const next = goalsOf({ ...work, threads: [one, { ...two, step: "Reading" }] })
  expect(next.find((g) => g.id === first.id) === first).toBe(first.id === "one")
  expect(next.find((g) => g.id === second.id) === second).toBe(second.id === "one")
})

it("puts things that happen together on one line, and the goal without what Remy was told around it", () => {
  const work: Work = { ...source.read(), requests: [], threads: [task("w", { state: "done" }), task("a", { started_at: 10 }), task("b", { started_at: 20 })], plans: [planOf([task("a"), task("b")], { thread: "w" })] }
  const lines = conversation([{ kind: "you", id: "1", at: 1, text: "Plan this goal:\nLaunch it" }], goalsOf(work)[0])
  expect(lines.map((l) => (l.kind === "event" ? [l.what, ...l.threads.map((t) => t.id)] : l.kind === "entry" && l.entry.kind === "you" && l.entry.text))).toEqual(["Launch it", ["Started", "a", "b"]])
})

const chat = (more: Partial<Thread> = {}): Thread[] => [task("lead", { agent: "remy", ...more }), task("help", { agent: "scout", parent: "lead" })]
const beside = { area: "code", page: "chat", id: "lead" } as const

it("goes back to Remy's own box when the helper he picked has finished, and never sends its words to Remy by itself", async () => {
  const { openTo, pick, choices, now, el, type, box, button } = await open(chat(), { plans: [] }, beside)
  const reply = () => el.querySelector<HTMLTextAreaElement>("textarea[aria-label='Reply']")
  expect(reply()).toBeTruthy()
  await openTo()
  expect(choices().map((c) => c.textContent)).toEqual(["Only Remy", "Everyone at work2", "Remy", "Task help"])
  await pick("Task help")
  await type("Check the links")
  const [lead, help] = chat()
  await now({ threads: [lead, { ...help, state: "done", run: undefined }] })
  expect(box().value).toBe("Check the links")
  expect(box().placeholder).toBe("Pick who gets it")
  expect(button("Send")!.disabled).toBe(true)
  await pick("Only Remy")
  expect(reply()!.value).toBe("Check the links")
})

it("gives him Remy's box again without a press when he had typed nothing", async () => {
  const { openTo, pick, now, el } = await open(chat(), { plans: [] }, beside)
  await openTo()
  await pick("Task help")
  const [lead, help] = chat()
  await now({ threads: [lead, { ...help, state: "done", run: undefined }] })
  expect(el.querySelector("textarea[aria-label='Reply']")).toBeTruthy()
})

it("lets him pick someone else on a plan when the one he picked has finished", async () => {
  const [a, b] = team()
  const { openTo, pick, choices, now, type, press, sent, button } = await open([a, b])
  await openTo()
  await pick("Patch")
  await now({ threads: [{ ...a, state: "done", run: undefined }, b] })
  await type("Use the new names")
  expect(button("Send")!.disabled).toBe(true)
  expect(choices().map((c) => c.textContent)).toEqual(["Scout"])
  await pick("Scout")
  await press("Send")
  expect(sent()).toMatchObject([{ type: "tell", runs: ["run-b"] }])
})

it("keeps writing to the one he picked until he picks someone else", async () => {
  const { openTo, pick, type, press, sent } = await open(team())
  await openTo()
  await pick("Patch")
  await type("Use the new names")
  await press("Send")
  await type("And the new colours")
  await press("Send")
  expect(sent().map((c) => c.type === "tell" && c.runs)).toEqual([["run-a"], ["run-a"]])
})

it("doesn't offer a choice when only one can take it, or the brain can't pass it on", async () => {
  const [a, b] = team()
  const { now } = await open([a, { ...b, state: "needs_you" }])
  expect(document.querySelector("[title='Who gets it']")).toBeNull()
  await now({ threads: team() })
  expect(document.querySelector("[title='Who gets it']")).toBeTruthy()
  await now({ tells: false })
  expect(document.querySelector("[title='Who gets it']")).toBeNull()
})

it("stays at the question he is answering when another comes, and keeps his words when he looks at that one", async () => {
  const threads = [task("a", { state: "needs_you" }), task("b", { agent: "scout", state: "needs_you" })]
  const own = { questions: [{ id: "q", text: "Which name?", options: ["This"], open: true as const }] }
  const { el, now, press, fill, answer, route, button } = await open(threads, { requests: [question("a", { at: 1, ...own })] })
  await fill("The short one")
  await now({ requests: [question("b", { at: 2, agent: "scout" }), question("a", { at: 1, ...own })] })
  const asks = () => el.querySelector("section[aria-label='Needs you']")!.textContent
  expect(asks()).toContain("1 of 2")
  expect(answer().value).toBe("The short one")
  await press("Next question")
  expect(asks()).toContain("Which one for b?")
  await press("Next question")
  expect(answer().value).toBe("The short one")
  await act(async () => route.go({ area: "code", page: "chat", id: "b" }))
  expect(asks()).toContain("Which one for b?")
  await press("All agents")
  expect(button("Next question")).toBeTruthy()
})

it("takes no press for a moment when a question takes the place of one that went", async () => {
  vi.useFakeTimers()
  try {
    const threads = [task("a", { state: "needs_you" }), task("b", { agent: "scout", state: "needs_you" })]
    const { el, now } = await open(threads, { requests: [question("a", { at: 1 }), question("b", { at: 2, agent: "scout" })] })
    const held = () => el.querySelector("section[aria-label='Needs you'] [inert]")
    expect(held()).toBeNull()
    await now({ requests: [question("b", { at: 2, agent: "scout" })] })
    expect(held()?.textContent).toContain("Which one for b?")
    await act(async () => { vi.advanceTimersByTime(700) })
    expect(held()).toBeNull()
  } finally { vi.useRealTimers() }
})

it("goes on with work that was cut off at one press, and shows why it stopped once and as no work", async () => {
  const cut = task("a", { state: "stopped", step: "Remy closed while this was running.", cut: "run-a", run: undefined })
  const log: Entry[] = [{ id: "e1", at: 1, kind: "you", text: "Fix the cart" }, { id: "e2", at: 2, kind: "notice", text: "Remy closed while this was running." }]
  for (const [threads, place] of [[[cut], "chat"], [[cut, task("b", { agent: "scout" })], "goal"]] as const) {
    source.entries = () => log
    const { el, press, sent, button } = await open([...threads], place === "chat" ? { plans: [] } : {}, { area: "code", page: "chat", id: "a" })
    expect(el.querySelectorAll("[role=log]")).toHaveLength(1)
    expect([...el.querySelectorAll("[role=log] p")].filter((p) => p.textContent === "Remy closed while this was running.")).toHaveLength(1)
    expect(el.querySelector("[aria-label=Working]")).toBeNull()
    expect([...el.querySelectorAll("button")].filter((b) => b.textContent === "Continue")).toHaveLength(1)
    await press("Continue")
    expect(sent()).toEqual([{ type: "thread.say", thread: "a", text: "Go on.", key: "go-on:run-a" }])
    expect(button("Continue")!.disabled).toBe(false)
    act(() => root!.unmount())
    root = undefined
    document.body.innerHTML = ""
    vi.restoreAllMocks()
  }
})

it("doesn't offer to go on without the words he is writing", async () => {
  const log: Entry[] = [{ id: "e1", at: 1, kind: "you", text: "Fix the cart" }]
  source.entries = () => log
  const { button } = await open([task("a", { state: "stopped", step: "Remy closed while this was running.", cut: "run-a", run: undefined })], { plans: [] }, { area: "code", page: "chat", id: "a" })
  const type = (text: string) => act(async () => {
    const field = document.querySelector("textarea")!
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, text)
    field.dispatchEvent(new Event("input", { bubbles: true }))
  })
  expect(button("Continue")).toBeDefined()
  await type("Leave the schema alone")
  expect(button("Continue")).toBeUndefined()
  await type("")
  expect(button("Continue")).toBeDefined()
})

it("says which helpers stop with an agent before it stops them", async () => {
  const { press, sent, el, route } = await open([...team(), task("h1", { parent: "a", agent: "atlas" }), task("h2", { parent: "h1", agent: "pixel" })])
  await act(async () => route.go({ area: "code", page: "chat", id: "a" }))
  await act(async () => [...el.querySelectorAll<HTMLButtonElement>("header button")].find((b) => b.textContent === "Stop")!.click())
  expect(el.textContent).toContain("Stop it and its 2 helpers?")
  expect(sent()).toEqual([])
  await press("Stop")
  expect(sent()).toMatchObject([{ type: "stop", thread: "a" }])
})

it("keeps what he typed about a plan away from its team once it has started", async () => {
  const [a, b] = team()
  const { el, now, button, press, box, sent } = await open([a, b], { plans: [planOf([a, b], { state: "ready" })] })
  const ask = () => el.querySelector<HTMLTextAreaElement>("textarea[aria-label='Change the plan']")!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(ask(), "Also add tests")
    ask().dispatchEvent(new Event("input", { bubbles: true }))
  })
  await now({ plans: [planOf([a, b])] })
  expect(box().value).toBe("")
  expect(button("Send")!.disabled).toBe(true)
  expect(el.textContent).toContain("Not sent before the plan started: Also add tests")
  await press("Use it")
  expect(box().value).toBe("Also add tests")
  expect(el.textContent).not.toContain("Not sent before")
  expect(sent()).toEqual([])
})

it("says why a task can't start, and leads to where he starts it anyway", async () => {
  const plan = planOf([task("a")])
  plan.pieces.push({ id: "z", title: "Publish it", text: "", agent: "scout", runner: "brain", after: ["a"], state: "blocked", reason: "“Task a” failed." })
  const { el, button } = await open([task("a")], { plans: [plan] })
  expect(el.querySelector("aside")!.textContent).toContain("ScoutCan’t start: “Task a” failed.")
  await act(async () => el.querySelector<HTMLButtonElement>("aside [data-row='scout'] button")!.click())
  expect(button("Start anyway")).toBeTruthy()
})

it("shows what Remy is doing beside his helpers, and moves the keyboard with him to an agent and back", async () => {
  const { el, press } = await open(chat({ step: "Reading the notes" }), { plans: [] }, beside)
  expect(el.querySelector("[role=log]")!.textContent).toContain("Reading the notes")
  await act(async () => { const row = el.querySelector<HTMLButtonElement>("aside [data-row='help'] button")!; row.click() })
  expect(document.activeElement?.getAttribute("aria-label")).toBe("All agents")
  await press("All agents")
  expect(document.activeElement?.closest("[data-row]")?.getAttribute("data-row")).toBe("help")
})

it("hides only the words he told several, not others that begin the same", () => {
  const [lead, help] = chat()
  const work: Work = { ...source.read(), plans: [], requests: [], threads: [lead, help] }
  const told = (text: string): Told => ({ id: "ins", project: "remy", at: 5, text, targets: [{ run: "run-lead", thread: "lead", title: "Task lead", state: "taken" }] })
  const said = (text: string, one: Told) => conversation([{ kind: "you", id: "1", at: 6, text }], goalsOf(work)[0], [one]).some((l) => l.kind === "entry")
  expect(said("Continue", told("Continue"))).toBe(false)
  expect(said("Continue with the API first", told("Continue"))).toBe(true)
  expect(said("A long message that was cut", told("A long message…"))).toBe(false)
  expect(said("Two lines\n\n- of it", told("Two lines - of it"))).toBe(false)
})

it("starts the goal he entered while the app was opening, once, when it is ready", async () => {
  const { projects, agents } = source.read()
  const { now, sent, route } = await open([], { loading: true, projects: [], agents: [], plans: [] }, { area: "code" })
  const goal = document.querySelector<HTMLTextAreaElement>("textarea")!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(goal, "Launch the site")
    goal.dispatchEvent(new Event("input", { bubbles: true }))
  })
  await act(async () => { goal.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })) })
  expect(sent()).toEqual([])
  await now({ loading: false, projects, agents })
  expect(sent()).toMatchObject([{ type: "plan.create", goal: "Launch the site", project: projects[0].id }])
  expect(route.read()).toMatchObject({ page: "goal", id: "ins" })
})

const write = (field: HTMLTextAreaElement, text: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, text)
  field.dispatchEvent(new Event("input", { bubbles: true }))
})
const working = (id: string, project: string, at: number) => task(id, { project, at })

it("starts his goal in the project he saw when he began to type, whatever happens elsewhere meanwhile", async () => {
  const [one, two] = source.read().projects
  const { now, sent, press } = await open([working("x", one.id, 5), working("y", two.id, 2)], { plans: [] }, { area: "code" })
  await write(document.querySelector("textarea")!, "Launch it")
  await now({ threads: [working("x", one.id, 5), working("y", two.id, 9)] })
  await press("Send")
  expect(sent()).toMatchObject([{ type: "plan.create", project: one.id }])
})

it("leaves a plan as soon as he removes it, and stays where he goes next", async () => {
  const [a, b] = team()
  const { press, run, route, el, now } = await open([a, b], { plans: [planOf([a, b], { state: "ready" })] })
  let answer = (_: { id: string }) => {}
  run.mockReturnValueOnce(new Promise((done) => { answer = done }))
  await press("Remove plan")
  await press("Remove")
  expect(el.textContent).not.toContain("This work is gone")
  expect(route.read().id).toBeUndefined()
  await act(async () => route.go({ area: "code", page: "chat", id: "a" }))
  await act(async () => answer({ id: "pln" }))
  await now({ plans: [] })
  expect(route.read()).toMatchObject({ page: "chat", id: "a" })
})

it("shows a question an agent waits for before words he kept from a request that closed, unless he goes back to those", async () => {
  const threads = [task("a", { state: "running" }), task("b", { agent: "scout", state: "needs_you" })]
  const kept = { id: "old", agent: "patch", kind: "send", title: "Send the note?", yes: "Send", at: 1, thread: "a", edited: "My words", closed: true } as unknown as Request
  const { el, now, press } = await open(threads, { requests: [kept] })
  const asks = () => el.querySelector("section[aria-label='Needs you']")!.textContent
  expect(asks()).toContain("Send the note?")
  await now({ requests: [question("b", { at: 2, agent: "scout" }), kept] })
  expect(asks()).toContain("Which one for b?")
  await press("Next question")
  expect(asks()).toContain("Send the note?")
  await now({ told: [] })
  expect(asks()).toContain("Send the note?")
})

it("takes only what was sent out of the box, and nothing joins it on the way", async () => {
  const [a, b] = team()
  const { el, now, press, type, box, button, run, sent } = await open([a, b], { plans: [planOf([a, b], { state: "ready" })] })
  await write(el.querySelector("textarea[aria-label='Change the plan']")!, "Also add tests")
  await now({ plans: [planOf([a, b])] })
  await type("Hello")
  let answer = (_: { id: string }) => {}
  run.mockReturnValueOnce(new Promise((done) => { answer = done }))
  await press("Send")
  expect(button("Use it")!.disabled).toBe(true)
  await press("Use it")
  await act(async () => answer({ id: "ins" }))
  expect(box().value).toBe("")
  expect(el.textContent).toContain("Also add tests")
  await press("Use it")
  expect(box().value).toBe("Also add tests")
  expect(sent()).toHaveLength(1)
})

it("doesn't bring back a question about stopping by itself", async () => {
  const helper = (id: string, more: Partial<Thread> = {}) => task(id, { parent: "a", agent: "atlas", ...more })
  const { now, el, route } = await open([...team(), helper("h1")])
  await act(async () => route.go({ area: "code", page: "chat", id: "a" }))
  await act(async () => [...el.querySelectorAll<HTMLButtonElement>("header button")].find((b) => b.textContent === "Stop")!.click())
  expect(el.textContent).toContain("Stop it and its helper?")
  await now({ threads: [...team(), helper("h1", { state: "done", run: undefined })] })
  await now({ threads: [...team(), helper("h1", { state: "done", run: undefined }), helper("h2")] })
  expect(el.textContent).not.toContain("Stop it and its helper?")
})

it("keeps the keyboard in the box when the one he wrote to has finished", async () => {
  const { openTo, pick, now, el, box } = await open(chat(), { plans: [] }, beside)
  await openTo()
  await pick("Task help")
  await act(async () => { document.querySelector("[role=menu]")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })) })
  // The menu hands the focus back to its button a moment after it closes.
  await vi.waitFor(() => expect(document.activeElement?.getAttribute("title")).toBe("Who gets it"))
  await act(async () => box().focus())
  const [lead, help] = chat()
  await now({ threads: [lead, { ...help, state: "done", run: undefined }] })
  expect(document.activeElement).toBe(el.querySelector("textarea[aria-label='Reply']"))
})

it("brings back a message to several, who gets it, and that it may have arrived, after the window closed", async () => {
  window.remyHomeKey = "home-a"
  const first = await open(team())
  await first.openTo()
  await first.pick("Patch", "Scout")
  await first.type("Use the new names")
  first.run.mockReturnValueOnce(new Promise(() => {}))
  await first.press("Send")
  act(() => root?.unmount()); document.body.innerHTML = ""; source.dispose(); source = new MockWork("live")
  const next = await open(team())
  expect(next.box().value).toBe("Use the new names")
  expect(next.sent()).toEqual([])
  await next.press("Send again")
  expect(next.sent()).toEqual(first.sent())
  expect(next.box().value).toBe("")
})

it("keeps his goal's words with the project they were for, when he looks at other work or the window closes", async () => {
  window.remyHomeKey = "home-a"
  const [one, two] = source.read().projects
  const first = await open([working("x", one.id, 5), working("y", two.id, 2)], { plans: [] }, { area: "code" })
  await write(document.querySelector("textarea")!, "Launch it")
  await act(async () => first.route.go({ area: "code", page: "chat", id: "y" }))
  const later = [working("x", one.id, 5), working("y", two.id, 9)]
  await first.now({ threads: later })
  await act(async () => first.route.go({ area: "code" }))
  expect(first.button(one.name)).toBeTruthy()
  act(() => root?.unmount()); document.body.innerHTML = ""; source.dispose(); source = new MockWork("live")
  const next = await open(later, { plans: [] }, { area: "code" })
  await next.press("Send")
  expect(next.sent()).toMatchObject([{ type: "plan.create", project: one.id, goal: "Launch it" }])
})

it("shows a waiting question before one he stepped to that has closed since", async () => {
  const threads = [task("a", { state: "needs_you" }), task("b", { agent: "scout", state: "needs_you" })]
  const a = question("a"), b = question("b", { at: 2, agent: "scout" })
  const { el, now, press } = await open(threads, { requests: [a, b] })
  const asks = () => el.querySelector("section[aria-label='Needs you']")!.textContent
  await press("Next question")
  expect(asks()).toContain("Which one for b?")
  await now({ requests: [a, { ...b, closed: true } as unknown as Request] })
  expect(asks()).toContain("Which one for a?")
})

it("keeps a completed plan’s usage partial until Show older brings in its missing tasks and runs", async () => {
  const done = (id: string, tokens: number) => task(id, { state: "done", run: undefined, spent: { tokens, runs: 1, reported: 1 } })
  const a = done("a", 30), b = done("b", 50), helper = { ...done("helper", 10), parent: a.id }
  const plan = planOf([a, b], { state: "done" })
  plan.pieces.forEach((piece) => { piece.state = "done" })
  const recent = Array.from({ length: 60 }, (_, i) => done("recent-" + i, 100))
  const { press, now, button } = await open(recent, { plans: [plan] })
  await press("Partial token usage")
  const receipt = () => document.querySelector('[role="dialog"][aria-label="Token usage"]')!.textContent
  expect(receipt()).toContain("2 tasks aren’t loaded")
  expect(receipt()).not.toContain("runs reported")

  await now({ threads: [...recent, a] })
  expect(button("Token usage: 30+ tokens")).toBeDefined()
  expect(receipt()).toContain("1 task isn’t loaded")

  await now({ threads: [...recent, a, helper] })
  expect(button("Token usage: 40+ tokens")).toBeDefined()
  expect(receipt()).toContain("1 task isn’t loaded")
  expect(receipt()).not.toContain("2 of 2 runs reported")

  await now({ threads: [...recent, a, helper, { ...b, spent: undefined }] })
  expect(receipt()).toContain("Still counting")
  await now({ threads: [...recent, a, helper, b] })
  expect(button("Token usage: 90 tokens")).toBeDefined()
  expect(receipt()).toContain("3 of 3 runs reported")
  expect(receipt()).not.toContain("Partial usage")
})

it("leaves a plan as soon as he closes it", async () => {
  const [a, b] = team().slice(0, 2).map((t) => ({ ...t, state: "done" as const, run: undefined }))
  const done = planOf([a, b])
  done.pieces.forEach((p) => { p.state = "done" })
  const { press, run, route } = await open([a, b], { plans: [done] })
  run.mockReturnValueOnce(new Promise(() => {}))
  await press("Close plan")
  await press("Close")
  expect(route.read().id).toBeUndefined()
})

it("puts helpers under who started them, where the one that needs him belongs", () => {
  const work: Work = { ...source.read(), plans: [], requests: [question("deep")], threads: [
    task("lead", { agent: "remy" }), task("a", { parent: "lead" }), task("b", { parent: "lead", state: "done" }), task("deep", { parent: "b", state: "needs_you" }),
  ] }
  const rows = agentRows(work, goalsOf(work).find((g) => g.id === "lead")!)
  expect(rows.map((r) => [r.id, r.depth, r.group, r.look])).toEqual([["b", 0, "asks", "works"], ["deep", 1, "asks", "asks"], ["a", 0, "works", "works"]])
})

it("keeps the side pane closed until he opens it or goes to what it shows", async () => {
  const { el, press, route } = await open(team())
  await press("Hide details")
  expect(el.querySelector("aside")).toBeNull()
  await act(async () => route.go({ area: "code", page: "changes", id: "b" }))
  expect(el.querySelector("aside")!.getAttribute("aria-label")).toBe("Scout")
  await act(async () => route.go({ area: "code", page: "goal", id: "pln" }))
  expect(el.querySelector("aside")).toBeNull()
  await press("Show details")
  expect(el.querySelector("aside")!.getAttribute("aria-label")).toBe("Team")
})

it("lists the team in the sidebar only where it isn't beside the conversation", async () => {
  const { route } = await open(team())
  const side = document.body.appendChild(document.createElement("div")), other = createRoot(side)
  await act(async () => other.render(<TooltipProvider><RemyProvider client={new RemyClient({ send: vi.fn(), subscribe: () => () => {} })}><WorkProvider store={new WorkStore(source)}><GoalSide route={route} native={false} /></WorkProvider></RemyProvider></TooltipProvider>))
  const list = () => [...side.querySelectorAll<HTMLButtonElement>("ul[aria-label=Team] button")]
  expect(list()).toHaveLength(0)
  await act(async () => route.go({ area: "code", page: "chat", id: "b" }))
  expect(list().map((b) => [b.textContent, b.getAttribute("aria-current")])).toEqual([["Patch", null], ["Scout", "page"], ["Juno", null]])
  await act(async () => list()[2].click())
  expect(route.read()).toEqual({ area: "code", page: "chat", id: "c" })
  act(() => other.unmount())
})

it("keeps what waits its turn above the box and out of the conversation, and gives the words back to change", async () => {
  const log: Entry[] = [{ id: "1", at: 1, kind: "you", text: "Fix it", run: "run-a" }, { id: "2", at: 2, kind: "you", text: "Then write the notes\nin two lines", run: "later" }]
  source.entries = () => log
  const { sent, press, el } = await open([task("a", { held: [{ run: "later", text: "Then write the notes" }] })], {}, { area: "code", page: "chat", id: "a" })
  const held = el.querySelector("[aria-label='Sent once this is done']")!
  expect(held.textContent).toContain("Then write the notes")
  expect([...el.querySelectorAll("p")].map((p) => p.textContent)).toContain("Fix it")
  expect([...el.querySelectorAll("p")].map((p) => p.textContent)).not.toContain("Then write the notes\nin two lines")
  await press("Edit")
  expect(sent().at(-1)).toMatchObject({ type: "thread.unsay", thread: "a", run: "later" })
  expect(el.querySelector("textarea")!.value).toBe("Then write the notes\nin two lines")
})

it("has a message he takes back to change wait again on Enter, says so before he presses, and sends it now in one step", async () => {
  const log: Entry[] = [{ id: "1", at: 1, kind: "you", text: "Fix it", run: "run-a" }, { id: "2", at: 2, kind: "you", text: "Then write the notes", run: "later" }]
  source.entries = () => log
  const waits = task("a", { held: [{ run: "later", text: "Then write the notes" }] }), place: Place = { area: "code", page: "chat", id: "a" }
  const { sent, press, button, now } = await open([waits], {}, place)
  const box = () => document.querySelector("textarea")!
  const enter = (altKey = false) => act(async () => { box().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", altKey, bubbles: true })) })
  await press("Edit")
  expect(button("Send")).toBeUndefined()
  expect(button("When done")).toBeTruthy()
  await write(box(), "Then write the notes in French")
  await enter()
  expect(sent().at(-1)).toMatchObject({ type: "thread.say", text: "Then write the notes in French", held: true })
  // What he writes next goes now, as always.
  await write(box(), "Use the old name")
  expect(button("Send")).toBeTruthy()
  await enter()
  expect(sent().at(-1)).toMatchObject({ text: "Use the old name" })
  expect(sent().at(-1)).not.toHaveProperty("held")
  await now({ threads: [{ ...waits }] })
  await press("Edit")
  await press("Send now")
  expect(sent().at(-1)).toMatchObject({ type: "thread.say", text: "Then write the notes" })
  expect(sent().at(-1)).not.toHaveProperty("held")
  // The work ended while he was changing it.
  await now({ threads: [{ ...waits }] })
  await press("Edit")
  await now({ threads: [task("a", { state: "done", run: undefined })] })
  expect(button("When done")).toBeUndefined()
  await enter()
  expect(sent().at(-1)).toMatchObject({ type: "thread.say", text: "Then write the notes" })
  expect(sent().at(-1)).not.toHaveProperty("held")
})

it("gives words he takes back to change to the one they waited for, whoever the box wrote to", async () => {
  const log: Entry[] = [{ id: "2", at: 2, kind: "you", text: "Then write the notes", run: "later" }]
  source.entries = () => log
  const [lead, help] = chat()
  const { openTo, pick, press, sent, el, box } = await open([{ ...lead, held: [{ run: "later", text: "Then write the notes" }] }, help], { plans: [] }, beside)
  await openTo()
  await pick("Everyone at work2")
  await press("Edit")
  const reply = el.querySelector<HTMLTextAreaElement>("textarea[aria-label='Reply']")!
  expect(reply.value).toBe("Then write the notes")
  expect(document.activeElement).toBe(reply)
  expect(box()).toBeNull()
  await press("When done")
  expect(sent().map((c) => c.type)).toEqual(["thread.unsay", "thread.say"])
  expect(sent().at(-1)).toMatchObject({ thread: lead.id, held: true })
})

it("finds a goal he archived, and says none matches only when none does", async () => {
  const old = task("old", { title: "Move the billing page", state: "done" })
  await open([task("a", { title: "Fix the login", state: "done" })], { plans: [], archived: [] })
  const read = source.read()
  let arrive = () => {}
  const away = vi.fn(() => new Promise<void>((done) => { arrive = done }))
  Object.assign(source, { away })
  const store = new WorkStore(source), side = document.body.appendChild(document.createElement("div")), other = createRoot(side)
  await act(async () => other.render(<TooltipProvider><RemyProvider client={new RemyClient({ send: vi.fn(), subscribe: () => () => {} })}><WorkProvider store={store}><GoalSide route={new Route({ area: "code" })} native={false} /></WorkProvider></RemyProvider></TooltipProvider>))
  await act(async () => side.querySelector<HTMLButtonElement>("button[aria-label='Find a goal']")!.click())
  const find = (words: string) => act(async () => {
    const input = side.querySelector<HTMLInputElement>("input")!
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, words)
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
  const archived = () => [...side.querySelectorAll("ul[aria-label=Archived] li")].map((li) => li.getAttribute("title"))
  const says = () => side.querySelector("[role=status]")?.textContent
  expect(away).not.toHaveBeenCalled()
  await find("billing")
  expect(says()).toBe("Loading…")
  const later = { ...read, archived: [old] }
  vi.mocked(source.read).mockImplementation(() => later)
  await act(async () => { arrive(); await find("billing p") })
  expect([archived(), says()]).toEqual([["Move the billing page"], undefined])
  await find("nothing like it")
  expect([archived(), says()]).toEqual([[], "No goal matches"])
  await find("login")
  expect([archived(), says()]).toEqual([[], undefined])
  expect(away).toHaveBeenCalledTimes(1)
  act(() => other.unmount())
})

it("says no goal matches only once every goal was looked through, and never while one comes back", async () => {
  const old = task("old", { title: "Move the billing page", state: "done" })
  const { run, now } = await open([task("a", { title: "Fix the login", state: "done" })], { plans: [], archived: [old] })
  const looks: { answer: () => void; fail: () => void }[] = []
  Object.assign(source, { away: async () => {}, find: () => new Promise<void>((answer, fail) => { looks.push({ answer, fail: () => fail(new Error("Remy didn’t answer.")) }) }) })
  const side = document.body.appendChild(document.createElement("div")), other = createRoot(side)
  await act(async () => other.render(<TooltipProvider><RemyProvider client={new RemyClient({ send: vi.fn(), subscribe: () => () => {} })}><WorkProvider store={new WorkStore(source)}><GoalSide route={new Route({ area: "code" })} native={false} /></WorkProvider></RemyProvider></TooltipProvider>))
  await act(async () => side.querySelector<HTMLButtonElement>("button[aria-label='Find a goal']")!.click())
  const find = (words: string) => act(async () => {
    const input = side.querySelector<HTMLInputElement>("input")!
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, words)
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
  const asked = (times: number) => vi.waitFor(() => expect(looks).toHaveLength(times))
  const says = () => side.querySelector("[role=status]")?.textContent
  await find("nothing like it")
  expect(says()).toBe("Loading…")
  await asked(1)
  expect(says()).toBe("Loading…")
  await act(async () => looks[0].answer())
  expect(says()).toBe("No goal matches")
  await find("nothing at all")
  expect(says()).toBe("Loading…")
  await asked(2)
  await act(async () => looks[1].fail())
  expect(says()).toBe("Couldn’t look through all your goals.")
  await find("billing")
  await asked(3)
  await act(async () => looks[2].answer())
  expect(says()).toBeUndefined()
  let back = () => {}
  run.mockImplementationOnce(() => new Promise((done) => { back = () => done({ id: "old" }) }))
  await act(async () => [...side.querySelectorAll("button")].find((b) => b.textContent === "Bring back")!.click())
  expect(says()).toBe("Loading…")
  await now({ threads: [task("a", { title: "Fix the login", state: "done" }), old], archived: [] })
  await act(async () => back())
  expect(says()).toBeUndefined()
  expect(side.querySelector("section div[title='Move the billing page']")).toBeTruthy()
  act(() => other.unmount())
})

it("reads an archived goal when no work is active and never shows another result's late history", async () => {
  const doors = task("doors", { title: "Measure the doors", state: "done" })
  const windows = task("windows", { title: "Measure the windows", state: "done" })
  const outside = task("chat", { title: "Measure the doors", state: "done", project: undefined })
  const reads: { id: string; answer: (value: ArchiveHistory) => void; fail: () => void }[] = []
  Object.assign(source, { archiveHistory: (id: string) => new Promise<ArchiveHistory>((answer, fail) => { reads.push({ id, answer, fail: () => fail(new Error("Offline")) }) }) })
  const { press, rows, sent, route } = await open([], { plans: [], archived: [doors, windows, outside] }, { area: "code" }, true)
  await press("Find a goal")
  const input = document.querySelector<HTMLInputElement>("input[aria-label='Find a goal']")!
  const find = (text: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text)
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
  const key = (key: string) => act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })) })
  const history = () => document.querySelector("[role=log][aria-label='Archived conversation']")
  await find("doors")
  expect(rows("Archived")).toHaveLength(1)
  await key("Enter")
  expect(route.read()).toMatchObject({ page: "archived", id: doors.id })
  await find("windows")
  await key("Enter")
  expect(reads.map((r) => r.id)).toEqual([doors.id, windows.id])
  await act(async () => reads[0].answer({ entries: [{ id: "late", kind: "notice", at: 1, text: "Wrong history" }] }))
  expect(history()?.textContent).toContain("Loading conversation…")
  expect(history()?.textContent).not.toContain("Wrong history")
  await act(async () => reads[1].fail())
  expect(history()?.textContent).toContain("Couldn’t load this conversation.")
  await press("Try again")
  await act(async () => reads[2].answer({ entries: [{ id: "right", kind: "notice", at: 1, text: "The windows are ready." }] }))
  expect(history()?.textContent).toContain("The windows are ready.")
  await key("Escape")
  expect(rows("Archived")).toEqual([])
  expect(history()?.textContent).toContain("The windows are ready.")
  expect(sent()).toEqual([])
})

it("finds a goal by its name, its team's work or its project, and folds a project but for what waits for him", async () => {
  const threads = [task("a", { title: "Fix the login", state: "done" }), task("b", { title: "Ship the site", state: "needs_you", project: "remy" }), task("c", { title: "Write tests for signing in", parent: "a", state: "done" })]
  await open(threads, { plans: [], requests: [question("b")] })
  const side = document.body.appendChild(document.createElement("div")), other = createRoot(side)
  await act(async () => other.render(<TooltipProvider><RemyProvider client={new RemyClient({ send: vi.fn(), subscribe: () => () => {} })}><WorkProvider store={new WorkStore(source)}><GoalSide route={new Route({ area: "code" })} native={false} /></WorkProvider></RemyProvider></TooltipProvider>))
  const goals = () => [...side.querySelectorAll("section div[title] > button")].map((b) => b.parentElement!.title)
  const find = () => side.querySelector<HTMLInputElement>("input")!
  expect(goals()).toEqual(["Ship the site", "Fix the login"])
  await act(async () => side.querySelector<HTMLButtonElement>("section[aria-label=remy] h3 button")!.click())
  expect(goals()).toEqual(["Ship the site"])
  await act(async () => side.querySelector<HTMLButtonElement>("button[aria-label='Find a goal']")!.click())
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(find(), "signing")
    find().dispatchEvent(new Event("input", { bubbles: true }))
  })
  expect(goals()).toEqual(["Fix the login"])
  await act(async () => side.querySelector<HTMLButtonElement>("section[aria-label=remy] h3 button")!.click())
  act(() => other.unmount())
})

it("discards a picked Stop review across an interruption and never retargets a replacement", async () => {
  const projects = [{ id: "remy", name: "Northstar", key: "NS", repos: [], branch: "main" }]
  const workers = team().map((t) => ({ id: t.run!, revision: 1, title: t.title, project: "remy", parents: [] as string[], queued: false }))
  const outside = { ...workers[0], id: "elsewhere", project: "south" }
  const { now, press, button, sent } = await open(team(), { projects, workers: [...workers, outside] }, undefined, true)
  const choose = async () => {
    await press("Stop several")
    const checks = document.querySelectorAll<HTMLInputElement>('[role="dialog"] input[type=checkbox]')
    expect(checks).toHaveLength(3)
    await act(async () => { checks[0].click(); checks[1].click() })
    await press("Review selection")
  }
  await choose()
  await now({ offline: true })
  await now({ offline: false })
  expect(document.body.textContent).toContain("Connection interrupted")
  expect(button("Stop 2 workers")!.disabled).toBe(true)
  await press("Cancel")
  await choose()
  await now({ workers: [{ ...workers[0], id: "replacement" }, workers[1], workers[2]] })
  expect(document.body.textContent).toContain("The work changed")
  expect(button("Stop 2 workers")!.disabled).toBe(true)
  await press("Cancel")
  expect(sent()).toEqual([])
})
