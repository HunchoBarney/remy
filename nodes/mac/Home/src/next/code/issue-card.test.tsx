// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import { TooltipProvider } from "@/components/ui/tooltip"
import { RemyProvider } from "@/state"
import { task } from "@/work/from-core"
import { MockWork } from "@/work/mock"
import { WorkProvider, WorkStore } from "@/work/store"
import { Route } from "../route"
import { Issues } from "./issues"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate
let root: Root, source: MockWork, route: Route
const send = vi.fn()
beforeEach(async () => {
  source = new MockWork("live")
  source.delay = 20
  route = new Route({ area: "code", page: "issues" })
  const client = new RemyClient({ send, subscribe: () => () => {} })
  client.start()
  const el = document.body.appendChild(document.createElement("div"))
  root = createRoot(el)
  await act(async () => root.render(<TooltipProvider><RemyProvider client={client}><WorkProvider store={new WorkStore(source, vi.fn(), undefined, () => client.words)}><Issues route={route} container={el} /></WorkProvider></RemyProvider></TooltipProvider>))
})
afterEach(() => { act(() => root.unmount()); document.body.innerHTML = ""; localStorage.clear() })

const open = (id?: string) => act(async () => route.go({ area: "code", page: "issues", id }))
/** To another issue and shut, so the card he comes back to is a new one. */
const leave = async () => { await open("i219"); await open() }
const card = () => document.querySelector<HTMLElement>("[role=dialog]")!
const button = (name: string) => [...card().querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent!.trim()) === name)
const press = (name: string) => act(async () => button(name)!.click())
const field = (name: string) => card().querySelector<HTMLTextAreaElement>(`[aria-label="${name}"]:is(input, textarea)`)
const type = (name: string, text: string) => act(async () => {
  const box = field(name)!
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(box), "value")!.set!.call(box, text)
  box.dispatchEvent(new Event("input", { bubbles: true }))
})
const answered = () => act(() => new Promise<void>((done) => setTimeout(done, 60)))
const saved = (id: string) => source.read().issues.find((i) => i.id === id)!

it("keeps a returned draft readable but out of a replacement's composer actions", async () => {
  let target = 1
  Object.assign(source, { commentTarget: () => target })
  await open("i218")
  const submit = () => act(async () => { field("Comment")!.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })) })
  await type("Comment", "Original only")
  let refuse!: () => void
  const run = source.run
  source.run = () => new Promise((_, reject) => { refuse = () => reject(new Error("No reply")) })
  await submit()
  expect(field("Comment")?.value).toBe("")
  source.run = run
  target++
  await act(async () => { await source.run({ type: "issue.update", issue: "i218", patch: { title: "Replacement" } }) })
  await act(async () => { refuse() })
  expect(field("Comment")?.value).toBe("Original only")
  expect(field("Comment")?.readOnly).toBe(true)
  expect(button("Start with Patch")?.disabled).toBe(true)
  await submit()
  await answered()
  expect(saved("i218").comments ?? []).toEqual([])
  await press("Clear draft")
  expect(field("Comment")?.value).toBe("")
  expect(field("Comment")?.readOnly).toBe(false)
  expect(button("Start with Patch")?.disabled).toBe(false)
})

it("keeps Start off while a correction is dirty, including after a failed save, until Save or Cancel", async () => {
  await act(async () => { await source.run({ type: "issue.comment", issue: "i218", text: "Deploy now." }) })
  await open("i218")
  await press("Edit comment")
  await type("Edit comment", "Do not deploy.")
  const start = () => button("Start with Patch")!
  expect(start().disabled).toBe(true)
  expect(card().textContent).toContain("Save or cancel your comment changes")
  await press("Start with Patch")
  expect(saved("i218").state).not.toBe("doing")
  source.failing = true
  await press("Save")
  await answered()
  expect(start().disabled).toBe(true)
  source.failing = false
  await press("Save")
  await answered()
  expect(saved("i218").comments![0].text).toBe("Do not deploy.")
  expect(start().disabled).toBe(false)
  await press("Edit comment")
  await type("Edit comment", "Another correction")
  await press("Cancel")
  expect(start().disabled).toBe(false)
  expect(saved("i218").comments![0].text).toBe("Do not deploy.")
})

it.each([0, 1])("shows both identical posts through the first echo and reply (press %i first)", async first => {
  await open("i218")
  const run = source.run
  const deliver: (() => void)[] = [], answer: (() => void)[] = []
  source.run = async command => {
    await new Promise<void>(done => deliver.push(done))
    const result = await run(command)
    await new Promise<void>(done => answer.push(done))
    return result
  }
  const both = () => expect(card().textContent?.match(/Thanks/g)).toHaveLength(2)
  for (let i = 0; i < 2; i++) {
    await type("Comment", "Thanks")
    await act(async () => { field("Comment")!.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })) })
  }
  both()
  for (const i of [first, 1 - first]) {
    deliver[i]()
    await answered()
    both()
    await act(async () => { answer.shift()!() })
    both()
  }
  expect(saved("i218").comments?.map(c => c.text)).toEqual(["Thanks", "Thanks"])
})

it("keeps an unsent comment readable and clearable when a reset omits the issue", async () => {
  Object.assign(source, { commentTarget: () => saved("i218") ? 1 : undefined })
  await open("i218")
  await type("Comment", "Check the release first.")
  const original = saved("i218")
  const refresh = () => act(async () => { await source.run({ type: "issue.update", issue: "i219", patch: { priority: 2 } }) })
  source.read().issues = source.read().issues.filter(i => i.id !== original.id)
  await refresh()
  expect(field("Unsent comment")?.value).toBe("Check the release first.")
  expect(field("Unsent comment")?.readOnly).toBe(true)
  expect(field("Comment")).toBeNull()
  expect(button("Start with Patch")).toBeUndefined()
  await press("Clear draft")
  source.read().issues = [original, ...source.read().issues]
  await refresh()
  expect(field("Comment")?.value).toBe("")
  expect(saved("i218").comments ?? []).toEqual([])
})

it("shows the returned draft behind whitespace and keeps Start off until it is cleared", async () => {
  let target = 1
  Object.assign(source, { commentTarget: () => target })
  await open("i218")
  await type("Comment", "Original only")
  const run = source.run
  let refuse!: () => void
  source.run = () => new Promise((_, reject) => { refuse = () => reject(new Error("No reply")) })
  await act(async () => { field("Comment")!.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })) })
  await type("Comment", " ")
  source.run = run
  target++
  await act(async () => { refuse() })
  expect(field("Unsent comment")?.value).toBe("Original only")
  expect(button("Start with Patch")?.disabled).toBe(true)
  await press("Clear draft")
  expect(field("Unsent comment")).toBeNull()
  expect(button("Start with Patch")?.disabled).toBe(false)
})

it.each(["same", "replacement", "profile", "cancel"])("keeps corrections scoped while a reset omits the issue: %s", async outcome => {
  await act(async () => { await source.run({ type: "issue.comment", issue: "i218", text: "Deploy now." }) })
  await open("i218")
  await press("Edit comment")
  await type("Edit comment", "Check the release first.")
  const original = saved("i218")
  const refresh = () => act(async () => { await source.run({ type: "issue.update", issue: "i219", patch: { priority: 2 } }) })
  source.read().issues = source.read().issues.filter(i => i.id !== original.id)
  await refresh()
  expect(field("Unsaved changes")?.value).toBe("Check the release first.")
  expect(field("Unsaved changes")?.readOnly).toBe(true)
  expect(field("Comment")).toBeNull()
  expect(button("Save")).toBeUndefined()
  if (outcome === "cancel") await press("Cancel")
  if (outcome === "profile") Object.assign(source, { generation: 1 })
  const replacement = { ...original, comments: [{ ...original.comments![0], id: "new" }] }
  source.read().issues = [outcome === "replacement" ? replacement : original, ...source.read().issues]
  await refresh()
  const start = () => button("Start with Patch")!.disabled
  expect(start()).toBe(outcome === "same" || outcome === "replacement")
  if (outcome === "same") {
    expect(field("Edit comment")?.value).toBe("Check the release first.")
    await press("Save")
    await answered()
    expect(saved("i218").comments![0].text).toBe("Check the release first.")
  } else {
    expect(field("Edit comment")).toBeNull()
    expect(button("Save")).toBeUndefined()
    if (outcome === "replacement") {
      expect(field("Unsaved changes")?.value).toBe("Check the release first.")
      await press("Discard changes")
    }
    expect(field("Unsaved changes")).toBeNull()
    expect(saved("i218").comments![0].text).toBe("Deploy now.")
  }
  expect(start()).toBe(false)
})

it("shows both posts before either is acknowledged", async () => {
  await open("i218")
  const run = source.run
  let release!: () => void
  const held = new Promise<void>(done => { release = done })
  source.run = async command => { await held; return run(command) }
  for (const text of ["First note", "Second note"]) {
    await type("Comment", text)
    await act(async () => { field("Comment")!.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })) })
  }
  expect(saved("i218").comments ?? []).toHaveLength(0)
  expect(card().textContent).toContain("First note")
  expect(card().textContent).toContain("Second note")
  release()
  await answered()
  expect(saved("i218").comments?.map(c => c.text)).toEqual(["First note", "Second note"])
})

it("lets a correction be copied or canceled while comments are unavailable", async () => {
  await act(async () => { await source.run({ type: "issue.comment", issue: "i218", text: "Deploy now." }) })
  await open("i218")
  await press("Edit comment")
  await type("Edit comment", "Check the release first.")
  saved("i218").comments = undefined
  await act(async () => { await source.run({ type: "issue.update", issue: "i218", patch: { priority: 2 } }) })
  expect(field("Unsaved changes")?.value).toBe("Check the release first.")
  expect(button("Save")).toBeUndefined()
  expect(button("Start with Patch")!.disabled).toBe(true)
  await press("Cancel")
  expect(field("Unsaved changes")).toBeNull()
  expect(button("Start with Patch")!.disabled).toBe(false)
})

it("keeps the editor and Start guard through a refresh, but never gives a replacement the draft", async () => {
  await act(async () => { await source.run({ type: "issue.comment", issue: "i218", text: "Deploy now." }) })
  await open("i218")
  await press("Edit comment")
  await type("Edit comment", "Check the release first.")
  const start = () => button("Start with Patch")!
  const first = saved("i218").comments![0]
  const refresh = (comments: typeof first[] | undefined) => act(async () => {
    saved("i218").comments = comments
    await source.run({ type: "issue.update", issue: "i218", patch: { priority: 2 } })
  })
  await refresh(undefined)
  expect(start().disabled).toBe(true)
  const another = { ...first, id: "another", seq: 3, text: "New comment" }
  await refresh([first, another])
  expect(field("Edit comment")?.value).toBe("Check the release first.")
  expect(start().disabled).toBe(true)
  await refresh([{ ...first, id: "replacement" }])
  expect(field("Edit comment")).toBeNull()
  expect(card().textContent).toContain("The comment you edited is no longer here")
  await press("Discard changes")
  expect(start().disabled).toBe(false)
  await press("Edit comment")
  expect(field("Edit comment")?.value).toBe("Deploy now.")
})

it.each(["Edit comment", "Remove comment"])("explains why %s is unavailable when the server loses support", async (action) => {
  await act(async () => { await source.run({ type: "issue.comment", issue: "i218", text: "Only on the Mac." }) })
  await open("i218")
  await press(action)
  if (action === "Edit comment") await type("Edit comment", "Also on the phone.")
  const submit = () => button(action === "Edit comment" ? "Save" : "Remove comment")!
  expect(submit().disabled).toBe(false)
  delete saved("i218").comments![0].seq
  await act(async () => { await source.run({ type: "issue.update", issue: "i218", patch: { priority: 2 } }) })
  expect(submit().disabled).toBe(true)
  expect(card().textContent).toContain("This version of Remy can’t change comments")
  await press("Cancel")
  expect(button(action)).toBeUndefined()
  expect(saved("i218").comments![0].text).toBe("Only on the Mac.")
})

it("keeps what he didn't save with its own issue until he saves or cancels it", async () => {
  await open("i218")
  await press("Edit description")
  await type("Description", "Also the phone.")
  await press("Edit title")
  await type("Title", "Stop everything")
  await open()

  await open("i219")
  expect(button("Edit description")!.textContent).toBe("Add a description")
  expect(field("Title")).toBeNull()
  await open()

  await open("i218")
  expect(field("Description")!.value).toBe("Also the phone.")
  expect(field("Title")!.value).toBe("Stop everything")
  expect(saved("i218").body).toBeUndefined()
  await act(async () => [...field("Description")!.closest("form")!.querySelectorAll("button")].find((b) => b.textContent === "Cancel")!.click())
  await open()
  await open("i218")
  expect(button("Edit description")!.textContent).toBe("Add a description")
  expect(field("Title")!.value).toBe("Stop everything")
})

it("keeps his words when a save fails, also after he has closed the issue", async () => {
  source.failing = true
  await open("i218")
  await press("Edit description")
  await type("Description", "Also the phone.")
  await press("Save")
  await leave()
  await answered()

  await open("i218")
  expect(field("Description")!.value).toBe("Also the phone.")
  expect(field("Description")!.readOnly).toBe(false)
  expect(saved("i218").body).toBeUndefined()

  source.failing = false
  source.delay = 500
  await press("Save")
  await leave()
  await open("i218")
  expect(field("Description")!.readOnly, "still on its way").toBe(true)
  await act(() => new Promise<void>((done) => setTimeout(done, 600)))
  expect(field("Description")).toBeNull()
  expect(button("Edit description")!.textContent).toBe("Also the phone.")
  expect(saved("i218").body).toBe("Also the phone.")
})

it("starts with the description on screen while the title is still being saved", async () => {
  source.delay = 300
  await open("i218")
  await press("Edit description")
  await type("Description", "First line. Second line.")
  await press("Edit title")
  await type("Title", "Stop everything")
  await act(async () => { field("Title")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })) })
  const run = vi.spyOn(source, "run")
  await press("Start with Patch")
  expect(field("Description")!.value).toBe("First line. Second line.")
  expect(field("Description")!.readOnly, "on its way with the press").toBe(true)
  expect(run.mock.calls.map(([command]) => command.type)).toEqual(["issue.update"])
  await vi.waitFor(async () => { await answered(); expect(run.mock.calls.length).toBeGreaterThan(1) }, 3000)
  expect(run.mock.calls.slice(0, 2).map(([command]) => command)).toMatchObject([{ patch: { body: "First line. Second line." } }, { patch: { state: "doing" } }])
  expect(saved("i218")).toMatchObject({ title: "Stop everything", body: "First line. Second line." })
})

it("says it changed somewhere else before an older draft can replace it", async () => {
  await open("i218")
  await press("Edit description")
  await type("Description", "Also the phone.")
  await leave()
  await act(async () => { await source.run({ type: "issue.update", issue: "i218", patch: { body: "Written on the Mac." } }) })

  await open("i218")
  expect(field("Description")!.value).toBe("Also the phone.")
  expect(card().querySelector("[role=status]")!.textContent).toContain("Written on the Mac.")
  expect(button("Replace it")).toBeDefined()
})

it("leads an issue in review to its result, and still lets him start it again", async () => {
  await open("i218")
  expect(button("See the result")).toBeUndefined()
  expect(card().textContent).toContain("Start with ")

  await open("i209")
  expect(button("Start again with Patch")).toBeDefined()
  await press("See the result")
  expect(route.read()).toEqual({ area: "code", page: "chat", id: "folders" })

  await open("i209")
  await press("Start again with Patch")
  await answered()
  expect(saved("i209").state).toBe("doing")
  expect(button("See the result")).toBeUndefined()
  expect(source.read().threads.filter((t) => t.issue === "i209")).toHaveLength(2)
})

it("can't be discarded while it is on its way, so a failed save still has his words", async () => {
  source.delay = 500
  source.failing = true
  await open("i218")
  await press("Edit description")
  await type("Description", "Also the phone.")
  await press("Save")
  expect(button("Cancel")!.disabled).toBe(true)
  await act(async () => { field("Description")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })) })
  expect(field("Description")!.value).toBe("Also the phone.")
  await act(() => new Promise<void>((done) => setTimeout(done, 600)))
  expect(field("Description")!.value).toBe("Also the phone.")
  expect(button("Cancel")!.disabled).toBe(false)
  expect(saved("i218").body).toBeUndefined()
})

it("sends his original wording when he chooses it over a change made elsewhere", async () => {
  const was = saved("i218").title
  await open("i218")
  await press("Edit title")
  await type("Title", "Stop everything")
  await leave()
  await act(async () => { await source.run({ type: "issue.update", issue: "i218", patch: { title: "Renamed on the Mac" } }) })

  await open("i218")
  await type("Title", was)
  source.failing = true
  await press("Replace it")
  await answered()
  await leave()
  await open("i218")
  expect(field("Title")!.value).toBe(was)
  expect(saved("i218").title).toBe("Renamed on the Mac")

  source.failing = false
  await press("Save")
  await answered()
  expect(saved("i218").title).toBe(was)
})

const work = () => source.read().threads.find((t) => t.id === "folders")!

it("doesn't offer as its result a task that has moved to another issue", async () => {
  work().issue = "i218"
  await open("i209")
  expect(button("See the result")).toBeUndefined()
})

it("still leads to the finished work when a later try failed, and not while one is going", async () => {
  const later = { ...work(), id: "again", state: "failed" as const, at: Date.now(), pull: undefined }
  source.read().threads.push(later)
  await open("i209")
  await press("See the result")
  expect(route.read()).toEqual({ area: "code", page: "chat", id: "folders" })

  later.state = "running" as never
  await open("i209")
  expect(button("See the result")).toBeUndefined()
})

it("says where a to-do came from and opens it there, and names what a smaller issue is part of", async () => {
  await open("t2")
  await press("Open in Asana")
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: "open", target: "https://app.asana.com" }))
  expect(button("Remove to-do")).toBeDefined()

  await open("i215")
  expect(button("Remove issue")).toBeDefined()
  await press(source.read().issues.find((i) => i.id === "i214")!.title)
  expect(route.read().id).toBe("i214")
})

it("offers on a to-do from another app only what can be done from here", async () => {
  const issue = task({ id: "x", list: "l", title: "Pay the gas bill", priority: "high", url: "javascript:alert(1)" }, [{ id: "l", name: "Inbox", source: "todoist" } as never])
  source.read().issues.push(issue)
  await open(issue.id)
  expect(card().textContent).toContain("Todoist")
  expect(card().textContent).toContain("High")
  expect(button("Open in Todoist")).toBeUndefined()
  expect(button("Remove to-do")).toBeUndefined()
  expect(field("Comment")).toBeNull()
  expect(card().textContent).not.toContain("With")
})
