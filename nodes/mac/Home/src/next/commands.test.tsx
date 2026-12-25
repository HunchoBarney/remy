// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { MockWork } from "@/work/mock"
import type { Entry, Printed, Step } from "@/work/model"
import { Refused, whyNot } from "@/work/refused"
import { WorkProvider, WorkStore } from "@/work/store"
import { Commands } from "./commands"
import { Steps } from "./steps"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const ran = (step: string, output: string, more: Partial<Step> = {}): Step => ({ text: "Ran " + output, output, command: true, more: true, id: { run: "r", step }, ...more })

let ends: (() => Promise<void>)[] = []
beforeEach(() => { vi.useFakeTimers(); Element.prototype.scrollIntoView = () => {} })
afterEach(async () => { for (const end of ends.splice(0)) await end(); vi.useRealTimers(); document.body.innerHTML = "" })

/** Shows a part of the page over commands that print what `said` holds. */
async function show(what: "log" | "steps", steps: Step[], said: Record<string, string | Error>) {
  const source = new MockWork("live"), thread = source.read().threads[0]
  let lines: Entry[] = [], tell = () => {}
  const subscribe = source.subscribe
  source.subscribe = (listener) => { tell = listener; return subscribe(listener) }
  source.entries = () => lines
  source.commands = async () => steps
  const output = vi.spyOn(source, "output").mockImplementation(async ({ step }) => { const it = said[step]; if (it instanceof Error) throw it; return it })
  const printed = vi.spyOn(source, "printed").mockImplementation(async () => ({ printed: Object.entries(said).reverse().map(([step, it]): Printed => (it instanceof Error ? { step, ...whyNot(it) } : { step, text: it })) }))
  const el = document.body.appendChild(document.createElement("div")), root = createRoot(el), store = new WorkStore(source)
  const draw = () => act(async () => root.render(<WorkProvider store={store}>{what === "log" ? <Commands thread={thread} /> : <Steps open entry={{ id: "e", at: 0, kind: "steps", agent: "", label: "", items: steps }} />}</WorkProvider>))
  await draw()
  ends.push(() => act(async () => { root.unmount(); source.dispose() }))
  const wait = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
  const button = (name: string) => [...el.querySelectorAll("button")].find((b) => b.textContent?.trim() === name || b.getAttribute("aria-label") === name)
  return {
    el, output, printed, wait, text: () => el.textContent ?? "",
    press: (name: string) => act(async () => button(name)!.click()),
    open: async () => { await act(async () => { const d = el.querySelector("details")!; d.open = true; d.dispatchEvent(new Event("toggle")) }); await wait() },
    find: (words: string) => act(async () => { const box = el.querySelector("input")!; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(box, words); box.dispatchEvent(new Event("input", { bubbles: true })) }),
    change: async (to: Step[]) => { steps = to; lines = [...lines]; await act(async () => tell()); await draw(); await wait() },
  }
}

it("opens a step to its command, what it prints while it runs, and how it ended", async () => {
  const said: Record<string, string | Error> = { a: "1 passed\n" }
  const going = ran("a", "npm test", { text: "Running npm test", going: Date.now() })
  const v = await show("steps", [going], said)
  await v.wait(3_000)
  // Nothing is read before he looks.
  expect(v.output).not.toHaveBeenCalled()
  await v.open()
  // The line already says the command, so it isn't said again.
  expect(v.text().match(/npm test/g)).toHaveLength(1)
  expect(v.text()).toContain("1 passed")
  said.a = "1 passed\n2 failed\n"
  await v.wait(1_000)
  expect(v.text()).toContain("2 failed")
  await v.change([ran("a", "npm test", { exit: 1, ms: 4_000 })])
  expect(v.text()).toContain("Ended with exit code 1 after 4s")
  const reads = v.output.mock.calls.length
  await v.wait(5_000)
  expect(v.output).toHaveBeenCalledTimes(reads)
})

it("reads the end of a command that ended while the window was hidden", async () => {
  const said: Record<string, string | Error> = { a: "" }
  const v = await show("steps", [ran("a", "npm test", { going: Date.now() })], said)
  await v.open()
  expect(v.text()).toContain("Nothing printed yet")
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true)
  const look = () => act(async () => { document.dispatchEvent(new Event("visibilitychange")) })
  await look()
  await v.wait(5_000)
  said.a = "3 failed\n"
  await v.change([ran("a", "npm test", { exit: 1, ms: 4_000 })])
  hidden.mockRestore()
  await look()
  await v.wait()
  expect(v.text()).toContain("3 failed")
  expect(v.text()).not.toContain("It printed nothing")
})

it("names a computer that is offline instead of showing an empty box, and tries again when he asks", async () => {
  const said: Record<string, string | Error> = { a: new Error("STUDIO-PC is offline. Open it there to see this.") }
  const v = await show("steps", [ran("a", "npm test", { ms: 900 })], said)
  await v.open()
  expect(v.text()).toContain("STUDIO-PC is offline. Open it there to see this.")
  expect(v.text()).not.toContain("It printed nothing")
  said.a = ""
  await v.press("Try again")
  await v.wait()
  expect(v.text()).toContain("It printed nothing")
})

it("shows every command as one log, goes on with the one that runs, and finds words in it", async () => {
  const said: Record<string, string | Error> = { a: "On branch main\n", b: new Error("What this printed isn’t here any more."), c: "test one\n" }
  const steps = [ran("a", "git status", { exit: 0, ms: 20 }), ran("b", "npm ci", { exit: 1, ms: 900 }), ran("c", "npm test", { going: Date.now() })]
  const v = await show("log", steps, said)
  await v.wait()
  expect(v.text()).toMatch(/\$ git status\nOn branch main.*\$ npm ci.*isn’t here any more.*exit code 1.*\$ npm test\ntest one/s)
  said.c = "test one\ntest two\n"
  await v.wait(1_000)
  expect(v.text()).toContain("test two")
  // What ended was read once, with the rest.
  expect(v.output.mock.calls.every(([{ step }]) => step === "c")).toBe(true)
  expect(v.printed).toHaveBeenCalledTimes(1)
  await v.find("TEST")
  expect([...v.el.querySelectorAll("mark")].map((m) => m.textContent)).toEqual(["test", "test", "test"])
  expect(v.text()).toContain("3 of 3")
  await v.press("Next")
  expect(v.text()).toContain("1 of 3")
  await v.find("nowhere")
  expect(v.text()).toContain("Not found")
})

it("offers to read a command again whose last read failed", async () => {
  const said: Record<string, string | Error> = { a: "so far\n" }
  const v = await show("log", [ran("a", "npm test", { going: Date.now() })], said)
  await v.wait()
  said.a = new Error("STUDIO-PC didn’t answer. Try again.")
  await v.change([ran("a", "npm test", { exit: 1, ms: 4_000 })])
  expect(v.text()).toContain("so far")
  expect(v.text()).toContain("STUDIO-PC didn’t answer.")
  said.a = "so far\nthe end\n"
  await v.press("Try again")
  await v.wait()
  expect(v.text()).toContain("the end")
  expect(v.text()).not.toContain("didn’t answer")
})

it("offers no second try for output that is gone for good", async () => {
  const gone = new Refused("What this printed isn’t here any more.", "not_found")
  const step = await show("steps", [ran("a", "npm ci", { exit: 0 })], { a: gone })
  await step.open()
  expect(step.text()).toContain("isn’t here any more")
  expect(step.text()).not.toContain("Try again")
  const log = await show("log", [ran("a", "npm ci", { exit: 0 }), ran("b", "npm test", { exit: 0 })], { a: gone, b: "ok\n" })
  await log.wait()
  expect(log.text()).toContain("isn’t here any more")
  expect(log.text()).not.toContain("Try again")
  // The same when nothing of its run can be read, unless that computer may answer the next time.
  const run = await show("log", [ran("a", "npm ci", { exit: 0 })], { a: new Error("STUDIO-PC didn’t answer. Try again.") })
  await run.wait()
  run.printed.mockRejectedValue(new Refused("STUDIO-PC is offline.", "refused"))
  await run.press("Try again")
  await run.wait()
  expect(run.text()).toContain("STUDIO-PC is offline.")
  run.printed.mockRejectedValue(new Refused("That step is gone.", "not_found"))
  await run.press("Try again")
  await run.wait()
  expect(run.text()).toContain("That step is gone.")
  expect(run.text()).not.toContain("Try again")
})

it("says that it copies only what is loaded while there is more", async () => {
  const v = await show("log", [ran("a", "npm ci", { exit: 0 }), ran("b", "npm test", { exit: 0 })], { a: new Error("Gone."), b: "ok\n" })
  await v.wait()
  const label = () => v.el.querySelector("[aria-label^=Copy]")!.getAttribute("aria-label")
  expect(label()).toBe("Copy all")
  v.printed.mockImplementation(async (_, below = 99) => ({ printed: below === 99 ? [{ step: "b", text: "ok\n" }] : [], next: below - 1 }))
  await v.press("Try again")
  await v.wait()
  expect(label()).toBe("Copy what’s loaded")
})

it("marks the newest places when there are too many, and stays at one when more is printed", async () => {
  const said: Record<string, string | Error> = { a: "drop\n".repeat(1_500), b: "one drop\n" }
  const v = await show("log", [ran("a", "npm test", { exit: 0 }), ran("b", "npm start", { going: Date.now() })], said)
  await v.wait()
  await v.find("drop")
  const marks = () => [...v.el.querySelectorAll("mark")], at = () => marks().findIndex((m) => m.className.includes("/70"))
  expect(marks()).toHaveLength(1_000)
  expect(v.text()).toContain("1000 of 1000+")
  expect(marks()[999].closest("pre")!.textContent).toContain("npm start")
  await v.press("Previous")
  expect(at()).toBe(998)
  said.b = "one drop\ntwo drop\n"
  await v.wait(1_000)
  expect(at()).toBe(997)
})

it("shows nothing has run, rather than waiting, when there are no commands or none kept what they printed", async () => {
  expect((await show("log", [], {})).text()).toBe("Nothing has run yet")
  const v = await show("log", [ran("a", "npm test", { more: undefined })], {})
  expect(v.text()).toContain("What this printed wasn’t kept")
  expect(v.printed).not.toHaveBeenCalled()
})
