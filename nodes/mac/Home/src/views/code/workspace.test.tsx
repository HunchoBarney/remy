// @vitest-environment happy-dom
import { act, StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { CodeClient, CodeCommand, CodeSnapshot, CodeThread } from "@/bridge/code"
import { CodeWorkspace } from "./workspace"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const store = { id: "store", name: "Store", path: "/work/store", mode: "ask" as const, branch: "main" }
const thread: CodeThread = { id: "cart", folderId: store.id, title: "Cart", branch: "fix/cart", status: "completed", steps: [] }
const approval = { id: "one", kind: "command" as const, detail: "npm test" }
const waiting: CodeThread = { ...thread, status: "waiting", approval }
let unmount: () => void
afterEach(() => unmount())

function mount(initial: Partial<CodeSnapshot> = {}, engine: Pick<CodeClient, "wake" | "sleep" | "openInClaude"> = {}) {
  let state: CodeSnapshot = {
    folders: [store], threads: [thread], codex: "ready", claude: "unavailable",
    modes: ["ask", "edit"], revision: 1, ...initial,
  }
  const listeners = new Set<() => void>()
  const push = (update: Partial<CodeSnapshot>) => {
    state = { ...state, ...update, revision: state.revision + 1 }
    listeners.forEach(fn => fn())
  }
  const send = vi.fn<CodeClient["send"]>(async () => {})
  const consumeOpen = vi.fn(() => push({ open: undefined }))
  const client: CodeClient = {
    getSnapshot: () => state,
    subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn) },
    send, consumeOpen, kept: { drafts: {} }, ...engine,
  }
  const el = document.createElement("div")
  document.body.append(el)
  const root = createRoot(el)
  unmount = () => { act(() => root.unmount()); el.remove() }
  act(() => root.render(<StrictMode><CodeWorkspace client={client} /></StrictMode>))
  const button = (name: string) => {
    const found = [...document.querySelectorAll("button")].find(b => (b.getAttribute("aria-label") ?? b.textContent?.trim()) === name)
    if (!found) throw new Error(`Missing button: ${name}`)
    return found
  }
  const field = (name = "Task") => el.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${name}"]`)!
  const type = (text: string, name?: string) => act(() => {
    const input = field(name)
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, text)
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
  const enter = (init?: KeyboardEventInit) => field().dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Enter", ...init }))
  const click = (name: string) => act(async () => { button(name).click() })
  const reopen = async () => {
    await act(async () => root.render(null))
    await act(async () => root.render(<StrictMode><CodeWorkspace client={client} /></StrictMode>))
  }
  return { el, send, consumeOpen, push, field, type, enter, click, button, reopen }
}

describe("Code workspace", () => {
  it("marks a task he stopped calmly, and one that failed with a warning", () => {
    const { el } = mount({ threads: [{ ...thread, status: "interrupted" }, { ...thread, id: "two", title: "Two", status: "failed" }] })
    const row = (label: string) => el.querySelector(`button[aria-label="${label}"]`)!
    expect(row("Cart, Stopped").querySelector(".text-destructive")).toBeNull()
    expect(row("Two, Failed").querySelector(".text-destructive")).not.toBeNull()
  })

  it("does not turn the second click of Send into Stop", async () => {
    const v = mount()
    v.type("Follow up")
    v.send.mockImplementationOnce(async () => v.push({ threads: [{ ...thread, status: "running" }] }))
    await v.click("Send")
    await act(async () => {
      v.button("Stop").dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 2 }))
    })
    expect(v.send).toHaveBeenCalledTimes(1)
    await v.click("Stop")
    expect(v.send.mock.lastCall?.[0]).toEqual({ type: "stop", threadId: thread.id })
  })

  it("keeps an edited Chat handoff on project reselection and same-Home remount, but not its context grant", async () => {
    const v = mount({ open: { nonce: 3, draft: "From Chat" } })
    await v.click("Store")
    expect(v.field().value).toBe("From Chat")
    v.type("Revision")
    await v.click("Context")
    v.type("One time", "Selection")
    await v.click("Attach once")
    await v.reopen()
    await v.click("New task in Store")
    expect(v.field().value).toBe("Revision")
    await v.click("Send")
    expect(v.send.mock.lastCall?.[0]).toEqual({ type: "send", text: "Revision", folderId: "store" })
    await v.reopen()
    await v.click("Store")
    expect(v.field().value).toBe("")
  })

  it("keeps an unsent task and where it was when Code closes and reopens in the same Home, but not a context grant", async () => {
    const v = mount()
    await v.click("New task in Store")
    v.type("Keep this unsent task 王秀英")
    await v.click("Context")
    v.type("One time", "Selection")
    await v.click("Attach once")
    await v.reopen()
    expect(v.field().value).toBe("Keep this unsent task 王秀英")
    expect(v.el.textContent).not.toContain("One time")
    expect(v.el.textContent).not.toContain("Attached once")
    await v.click("Cart, Completed")
    v.type("Thread follow-up")
    await v.reopen()
    expect(v.field().value).toBe("Thread follow-up")
    await v.click("New task in Store")
    expect(v.field().value).toBe("Keep this unsent task 王秀英")
    expect(v.send).not.toHaveBeenCalled()
  })

  it("reopens on a waiting Chat handoff, not on the place Code kept", async () => {
    const v = mount({ open: { nonce: 4, draft: "From Chat" } })
    await v.click("Store")
    expect(v.field().value).toBe("From Chat")
    await v.click("Cart, Completed")
    v.type("Thread follow-up")
    await v.reopen()
    expect(v.field().value).toBe("From Chat")
  })

  it("never brings back a task that was sent while Code closed, and brings back one whose send failed", async () => {
    const v = mount()
    v.type("Sent once")
    let resolve = () => {}
    v.send.mockImplementationOnce(() => new Promise(done => { resolve = done }))
    await v.click("Send")
    await v.reopen()
    expect(v.field().value).toBe("")
    await act(async () => { resolve() })
    await v.reopen()
    expect(v.field().value).toBe("")
    v.type("Failed once")
    let reject = (_: Error) => {}
    v.send.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail }))
    await v.click("Send")
    await v.reopen()
    await act(async () => { reject(new Error("No reply")) })
    await v.reopen()
    expect(v.field().value).toBe("Failed once")
  })

  it("keeps a follow-up while another command on its thread is in flight", async () => {
    const v = mount()
    v.type("Unsent follow-up")
    let resolve = () => {}
    v.send.mockImplementationOnce(() => new Promise(done => { resolve = done }))
    await v.click("Changes")
    await v.click("Compare working copy")
    await v.click("New task in Store")
    await v.reopen()
    await v.click("Cart, Completed")
    expect(v.field().value).toBe("Unsent follow-up")
    await act(async () => { resolve() })
  })

  it("shows what a closed view's late answer means in the view that replaced it", async () => {
    const v = mount({ codex: "signedOut" })
    v.type("Fails late")
    let reject = (_: Error) => {}
    v.send.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail }))
    act(() => v.push({ codex: "ready" }))
    await v.click("Send")
    act(() => v.push({ codex: "signedOut" }))
    let answer = () => {}
    v.send.mockImplementationOnce(() => new Promise(done => { answer = done }))
    await v.click("Engine")
    await v.click("Connect ChatGPT")
    await v.reopen()
    await act(async () => { reject(new Error("No reply")) })
    await act(async () => { answer() })
    expect(v.field().value).toBe("Fails late")
    await v.click("Engine")
    expect(v.button("Connect ChatGPT").disabled).toBe(false)
    expect(document.body.textContent).toContain("Finish signing in in your browser.")
  })

  it("falls back to the latest thread when the kept one was forgotten while Code was closed", async () => {
    const other: CodeThread = { ...thread, id: "receipt", title: "Receipt" }
    const v = mount({ threads: [thread, other] })
    await v.click("Cart, Completed")
    await v.reopen()
    act(() => v.push({ threads: [other] }))
    await v.reopen()
    expect(v.el.textContent).not.toContain("unavailable")
    expect(v.field()).toBeTruthy()
  })

  it("keeps a pending ChatGPT sign-in when Code closes before the Mac answers Connect", async () => {
    const v = mount({ codex: "signedOut" })
    let resolve = () => {}
    v.send.mockImplementationOnce(() => new Promise(done => { resolve = done }))
    await v.click("Engine")
    await v.click("Connect ChatGPT")
    await v.reopen()
    await act(async () => { resolve() })
    await v.reopen()
    await v.click("Engine")
    expect(document.body.textContent).toContain("Finish signing in in your browser.")
  })

  it("keeps a pending ChatGPT sign-in across closing and reopening Code until Refresh", async () => {
    const v = mount({ codex: "signedOut" })
    await v.click("Engine")
    await v.click("Connect ChatGPT")
    await v.reopen()
    await v.click("Engine")
    expect(document.body.textContent).toContain("Finish signing in in your browser.")
    expect(v.button("Connect ChatGPT").disabled).toBe(false)
    await v.click("Refresh")
    expect(v.button("Connect ChatGPT").disabled).toBe(false)
    await v.reopen()
    await v.click("Engine")
    expect(document.body.textContent).not.toContain("Finish signing in")
    expect(v.send.mock.calls.filter(([command]) => command.type === "connect")).toHaveLength(1)
  })

  it("rebuilds the diff after a restart only on explicit local review", async () => {
    const v = mount()
    await v.click("Changes")
    expect(v.send).not.toHaveBeenCalled()
    await v.click("Compare working copy")
    expect(v.send.mock.calls).toEqual([[{ type: "review", threadId: "cart" }]])
    act(() => v.push({ threads: [{ ...thread, baseline: "aed21577", diff: "" }] }))
    expect(v.el.textContent).toContain("No changes")
    expect(v.el.textContent).toContain("aed21577")
  })

  it("opens the latest thread on cold refresh, then respects an explicit new task", async () => {
    const v = mount({ folders: [], threads: [], offline: true })
    act(() => v.push({ folders: [store], threads: [thread], offline: false }))
    expect(v.el.querySelector(".code-heading h2")?.textContent).toBe(thread.title)
    await v.click("New task")
    v.type("Next")
    act(() => v.push({ threads: [thread, { ...thread, id: "other" }] }))
    expect(v.field().value).toBe("Next")
    await v.click("Send")
    expect(v.send.mock.lastCall![0]).toEqual({ type: "send", folderId: store.id, text: "Next" })
  })

  it("resolves a cold Chat handoff to a new task without borrowing the latest thread", async () => {
    const v = mount({ folders: [], threads: [], offline: true, open: { nonce: 3, draft: "From Chat" } })
    act(() => v.push({ folders: [store], threads: [thread], offline: false }))
    expect(v.field().value).toBe("From Chat")
    await v.click("Send")
    expect(v.send.mock.lastCall![0]).toEqual({ type: "send", folderId: store.id, text: "From Chat" })
  })

  it("holds a Home deep link rather than switching to an unrelated thread", async () => {
    const v = mount({ folders: [], threads: [], open: { nonce: 4, threadId: "cart" } })
    act(() => v.push({ folders: [store], threads: [{ ...thread, id: "other", title: "Other" }] }))
    expect(v.el.textContent).toContain("Thread unavailable")
    expect(v.button("Send").disabled).toBe(true)
    act(() => v.push({ threads: [waiting] }))
    await v.click("Deny")
    expect(v.send.mock.calls).toEqual([[{ type: "answer", threadId: "cart", approvalId: "one", allow: false }]])
  })

  it("does not authorize stale or unavailable permissions, even with a live approval", async () => {
    const v = mount({ threads: [waiting], codex: "limit" })
    expect(v.button("Allow once").disabled).toBe(true)
    expect(v.button("Stop").disabled).toBe(false)
    expect(v.button("Folder permissions").textContent).toContain("Read-only + checks")
  })
  it("says Read-only never leaves its sandbox, and only Edit asks for wider access", () => {
    const v = mount({})
    expect(v.button("Folder permissions").title).toBe("Sandboxed commands can run. Nothing runs outside the sandbox.")
  })
  it("opens a Chat draft once in a new task, never sending on mount, empty Enter, IME or repeat", async () => {
    const v = mount({ open: { nonce: 1, draft: "Check prices" } })
    expect(v.consumeOpen).toHaveBeenCalledTimes(1)
    expect(v.field().value).toBe("Check prices")
    act(() => { v.enter({ isComposing: true }); v.enter({ repeat: true }); v.enter({ shiftKey: true }) })
    v.type("   ")
    act(() => { v.enter() })
    expect(v.button("Send").disabled).toBe(true)
    expect(v.send).not.toHaveBeenCalled()
    v.type("Check prices")
    await act(async () => { v.enter(); v.enter(); v.button("Send").click() })
    expect(v.send.mock.calls).toEqual([[{ type: "send", folderId: "store", text: "Check prices" }]])
  })

  it("requires a fresh review after editing, and attaches the exact text to one send only", async () => {
    const v = mount()
    await v.click("Context")
    const selection = "  2:40 PM review\nKeep the footer.  "
    v.type("old", "Selection")
    await v.click("Attach once")
    await v.click("Context")
    v.type(selection, "Selection")
    await v.click("Back to task")
    v.type("Check")
    await v.click("Send")
    await v.click("Context")
    await v.click("Attach once")
    v.type("Next")
    await v.click("Send")
    v.type("Again")
    await v.click("Send")
    expect(v.send.mock.calls.map(([cmd]) => (cmd as Extract<CodeCommand, { type: "send" }>).context))
      .toEqual([undefined, selection, undefined])
  })

  it("keeps rejected text, revokes the attachment and never retries automatically", async () => {
    const v = mount()
    v.send.mockRejectedValueOnce(new Error("No reply"))
    await v.click("Context")
    v.type("Use blue", "Selection")
    await v.click("Attach once")
    v.type("Do it")
    await v.click("Send")
    expect(v.el.textContent).toContain("No reply")
    expect(v.field().value).toBe("Do it")
    act(() => v.push({ codex: "ready" }))
    expect(v.send).toHaveBeenCalledTimes(1)
    await v.click("Send")
    expect(v.send.mock.lastCall![0]).not.toHaveProperty("context")
  })

  it("rejects a stale decision before React commits and deduplicates rapid answers", async () => {
    const v = mount({ threads: [waiting] })
    const stale = v.button("Allow once")
    act(() => {
      v.push({ threads: [{ ...waiting, approval: { ...approval, id: "two", detail: "npm ci" } }] })
      stale.click()
    })
    expect(v.send).not.toHaveBeenCalled()
    expect(v.el.textContent).toContain("npm ci")
    await act(async () => { v.button("Deny").click(); v.button("Allow once").click() })
    expect(v.send.mock.calls).toEqual([[{ type: "answer", threadId: "cart", approvalId: "two", allow: false }]])
  })

  it("retires the old button even when a command changes under the same request id", async () => {
    const v = mount({ threads: [waiting] })
    const stale = v.button("Allow once")
    act(() => v.push({ threads: [{ ...waiting, approval: { ...approval, detail: "npm ci" } }] }))
    expect(stale.isConnected).toBe(false)
    await act(async () => { stale.click() })
    expect(v.send).not.toHaveBeenCalled()
  })

  it("locks a folder while a new task is pending, not unrelated folders", async () => {
    const other = { ...store, id: "notes", name: "Notes", path: "/work/notes" }
    const v = mount({ folders: [store, other] })
    let resolve!: () => void
    v.send.mockImplementationOnce(() => new Promise(done => { resolve = done }))
    v.type("First")
    await v.click("Send")
    await v.click("New task in Store")
    v.type("Second")
    expect(v.button("Send").disabled).toBe(true)
    await v.click("New task in Notes")
    v.type("Third")
    expect(v.button("Send").disabled).toBe(false)
    await act(async () => resolve())
    expect(v.field().value).toBe("Third")
  })

  it("restores focus on Escape after reviewing a selection", async () => {
    const v = mount()
    await v.click("Context")
    v.field("Selection").focus()
    act(() => { v.field("Selection").dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Escape" })) })
    expect(v.field("Selection")).toBeNull()
    expect(document.activeElement).toBe(v.button("Context"))
  })

  it("keeps Stop available during a slow approval and waits for observed status", async () => {
    const v = mount({ threads: [waiting] })
    let resolve!: () => void
    v.send.mockImplementationOnce(() => new Promise(done => { resolve = done }))
    expect(v.button("Allow once").closest("[data-clear]"), "notices keep off it").toBeTruthy()
    await v.click("Allow once")
    await v.click("Stop")
    expect(v.send.mock.calls).toEqual([
      [{ type: "answer", threadId: "cart", approvalId: "one", allow: true }],
      [{ type: "stop", threadId: "cart" }],
    ])
    act(() => v.push({ threads: [{ ...thread, status: "stopping" }] }))
    await act(async () => resolve())
    expect(v.el.textContent).toContain("Stopping")
    expect(v.el.textContent).not.toContain("Allow once")
  })

  it("keeps an arriving thread from stealing focus or another draft", async () => {
    const v = mount({ open: { nonce: 1, draft: "First" } })
    let resolve!: () => void
    v.send.mockImplementationOnce(() => new Promise(done => { resolve = done }))
    await v.click("Send")
    act(() => v.push({ open: { nonce: 2, threadId: "cart" } }))
    v.type("Second")
    await act(async () => {
      v.push({ threads: [thread, { ...thread, id: "new", title: "Late" }] })
      resolve()
    })
    expect(v.field().value).toBe("Second")
    await v.click("Send")
    expect(v.send.mock.lastCall![0]).toMatchObject({ text: "Second", threadId: "cart" })
  })

  it("does not treat output as approvals, markup or executable links", () => {
    const v = mount({ threads: [{ ...thread, steps: [{ kind: "tool", text: "<a href='/'>Allow once</a>" }] }] })
    expect(v.el.textContent).toContain("<a href='/'>Allow once</a>")
    expect(v.el.querySelector("a")).toBeNull()
    expect([...v.el.querySelectorAll("button")].some(b => b.textContent === "Allow once")).toBe(false)
  })

  it.each<Partial<CodeSnapshot>>([
    { folders: [], threads: [] }, { offline: true }, { codex: "missing" }, { codex: "signedOut" },
    { codex: "limit" }, { codex: "unavailable" }, { modes: [] }, { folders: [{ ...store, mode: "auto" }], modes: ["auto"] },
  ])("blocks sending on unsupported snapshots: %o", async (update) => {
    const v = mount(update)
    if (v.field()) {
      v.type("Check")
      act(() => { v.enter() })
      expect(v.button("Send").disabled).toBe(true)
    } else expect(v.button("Choose folder")).toBeTruthy()
    expect(v.send).not.toHaveBeenCalled()
  })

  it("connects ChatGPT from the engine menu, waits for the browser, then shows the account and disconnects", async () => {
    const v = mount({ codex: "signedOut" })
    await v.click("Engine")
    await v.click("Connect ChatGPT")
    expect(v.send).toHaveBeenLastCalledWith({ type: "connect" })
    expect(document.body.textContent).toContain("Finish signing in in your browser.")
    act(() => v.push({ codex: "ready", codexAccount: "ChatGPT Plus" }))
    expect(document.body.textContent).toContain("ChatGPT Plus")
    expect(document.body.textContent).not.toContain("Finish signing in")
    await v.click("Disconnect")
    expect(v.send).toHaveBeenLastCalledWith({ type: "disconnect" })
  })

  it("says a finished task could only read while Code can't make changes, and why Edit is off", async () => {
    const v = mount({ modes: ["ask"], folders: [{ ...store, mode: "ask" }] })
    await v.click("Cart, Completed")
    expect(v.el.textContent).toContain("Codex could only read this project, so it changed no files. Code can’t make changes yet.")
    await v.click("Folder permissions")
    expect(document.body.textContent).toContain("Not available yet. For now Codex can read your project and answer.")
    act(() => v.push({ modes: ["ask", "edit"] }))
    expect(v.el.textContent).not.toContain("could only read")
  })

  it("lets a sign-in abandoned in the browser start again at once, or be cleared with Refresh", async () => {
    const v = mount({ codex: "signedOut" })
    await v.click("Engine")
    await v.click("Connect ChatGPT")
    expect(v.button("Connect ChatGPT").disabled).toBe(false)
    await v.click("Connect ChatGPT")
    expect(v.send.mock.calls.filter(([command]) => command.type === "connect")).toHaveLength(2)
    await v.click("Refresh")
    expect(document.body.textContent).not.toContain("Finish signing in")
    expect(v.button("Connect ChatGPT").disabled).toBe(false)
  })

  it("holds Send while Disconnect is with the helper", async () => {
    const v = mount({ codexAccount: "ChatGPT Plus" })
    v.type("Check")
    expect(v.button("Send").disabled).toBe(false)
    let resolve = () => {}
    v.send.mockImplementationOnce(() => new Promise(done => { resolve = done }))
    await v.click("Engine")
    await v.click("Disconnect")
    expect(v.button("Send").disabled).toBe(true)
    await act(async () => { resolve() })
    expect(v.button("Send").disabled).toBe(false)
  })

  it("wakes the Code engine when the Code surface opens and on Refresh, and lets it sleep on leaving", async () => {
    const wake = vi.fn(async () => {})
    const sleep = vi.fn()
    const v = mount({}, { wake, sleep })
    const opened = wake.mock.calls.length
    expect(opened).toBeGreaterThan(sleep.mock.calls.length)
    await v.click("Engine")
    await v.click("Refresh")
    expect(wake).toHaveBeenCalledTimes(opened + 1)
    unmount()
    expect(sleep.mock.calls.length).toBe(wake.mock.calls.length - 1)
  })

  it("reads Starting, not an error, while the Mac starts the Code engine", async () => {
    const v = mount({ codex: "starting" })
    expect(v.button("Engine").textContent).toContain("Starting…")
    expect(v.button("Engine").querySelector(".text-destructive")).toBeNull()
    act(() => v.push({ codex: "ready" }))
    expect(v.button("Engine").textContent).not.toContain("Starting")
  })

  it("takes a message while Codex starts, shows it waiting, and sends it once when Codex is there", async () => {
    const v = mount({ codex: "starting" })
    v.type("Fix the cart")
    await act(async () => { v.enter(); v.enter() })
    expect(v.send).not.toHaveBeenCalled()
    expect(v.el.textContent).toContain("Waiting for Codex")
    expect(v.field().value).toBe("Fix the cart")
    await act(async () => v.push({ codexAccount: "ChatGPT Plus" }))
    expect(v.send).not.toHaveBeenCalled()
    await act(async () => v.push({ codex: "ready" }))
    expect(v.send.mock.calls.filter(([c]) => c.type === "send")).toHaveLength(1)
    expect(v.send).toHaveBeenLastCalledWith(expect.objectContaining({ type: "send", text: "Fix the cart" }))
    expect(v.el.textContent).not.toContain("Waiting for Codex")
    expect(v.field().value).toBe("")
  })

  it("gives a waiting message back, and says why, when Codex turns out signed out", async () => {
    const v = mount({ codex: "starting" })
    v.type("Fix the cart")
    await act(async () => { v.enter() })
    await act(async () => v.push({ codex: "signedOut" }))
    expect(v.send).not.toHaveBeenCalled()
    expect(v.el.querySelector("[role=alert]")!.textContent).toBe("Connect ChatGPT first.")
    expect(v.field().value).toBe("Fix the cart")
  })

  it("sends messages that waited in two projects one after the other", async () => {
    const v = mount({ codex: "starting", threads: [], folders: [store, { ...store, id: "site", name: "Site", path: "/work/site" }] })
    await v.click("New task in Store")
    v.type("Fix the cart")
    await act(async () => { v.enter() })
    await v.click("New task in Site")
    v.type("Fix the footer")
    await act(async () => { v.enter() })
    let first = () => {}
    v.send.mockImplementationOnce(() => new Promise(done => { first = done }))
    await act(async () => v.push({ codex: "ready" }))
    const sent = () => v.send.mock.calls.map(([c]) => c.type === "send" && c.text)
    expect(sent()).toEqual(["Fix the cart"])
    await act(async () => first())
    expect(sent()).toEqual(["Fix the cart", "Fix the footer"])
  })

  it("still shows a waiting message when Code closes and opens again, and sends it once", async () => {
    const v = mount({ codex: "starting" })
    v.type("Fix the cart")
    await act(async () => { v.enter() })
    await v.reopen()
    expect(v.el.textContent).toContain("Waiting for Codex")
    expect(v.field().value).toBe("Fix the cart")
    expect(v.button("Send").disabled).toBe(true)
    await act(async () => { v.enter() })
    await act(async () => v.push({ codex: "ready" }))
    expect(v.send).toHaveBeenCalledTimes(1)
    expect(v.el.textContent).not.toContain("Waiting for Codex")
    expect(v.field().value).toBe("")
  })

  it("clears a waiting draft from Chat once it was sent, also when Code closed and opened again", async () => {
    const v = mount({ codex: "starting", open: { nonce: 3, draft: "From Chat" } })
    await act(async () => { v.enter() })
    await v.reopen()
    expect(v.el.textContent).toContain("Waiting for Codex")
    expect(v.field().value).toBe("From Chat")
    await act(async () => v.push({ codex: "ready" }))
    expect(v.send.mock.calls.filter(([c]) => c.type === "send")).toHaveLength(1)
    expect(v.field().value).toBe("")
    await v.reopen()
    expect(v.field().value).toBe("")
  })

  it("says why a waiting message came back when he had left it, until he changes or sends it", async () => {
    const v = mount({ codex: "starting" })
    v.type("Fix the cart")
    await act(async () => { v.enter() })
    await v.reopen()
    await act(async () => v.push({ codex: "signedOut" }))
    const alert = () => v.el.querySelector("[role=alert]")?.textContent
    expect(alert()).toBe("Connect ChatGPT first.")
    expect(v.field().value).toBe("Fix the cart")
    act(() => v.push({ codex: "starting" }))
    await act(async () => { v.enter() })
    expect(alert()).toBeUndefined()
    await v.click("New task in Store")
    await act(async () => v.push({ codex: "signedOut" }))
    expect(alert()).toBeUndefined()
    await v.click("Cart, Completed")
    expect(alert()).toBe("Connect ChatGPT first.")
    expect(v.field().value).toBe("Fix the cart")
    v.type("Fix the header")
    expect(alert()).toBeUndefined()
  })

  it("opens a finished task's working copy in Claude only behind its flag, and only once Claude Code is ready", async () => {
    const hidden = mount({ claude: "ready" })
    expect(hidden.el.textContent).not.toContain("Open in Claude")
    unmount()
    const v = mount({ claude: "unavailable" }, { openInClaude: true })
    expect(v.button("Open in Claude").disabled).toBe(true)
    act(() => v.push({ claude: "ready" }))
    v.send.mockRejectedValueOnce(new Error("Claude Code isn’t installed on this Mac."))
    await v.click("Open in Claude")
    expect(v.send.mock.lastCall?.[0]).toEqual({ type: "openTerminal", threadId: thread.id })
    expect(v.el.querySelector("[role=alert]")?.textContent).toBe("Claude Code isn’t installed on this Mac.")
    act(() => v.push({ threads: [{ ...thread, status: "running" }] }))
    expect(v.el.textContent).not.toContain("Open in Claude")
  })

  it("says why Open in Claude is unavailable where a pointer can reach it, and the Engine menu agrees with Claude's state", async () => {
    const v = mount({ claude: "unavailable" }, { openInClaude: true })
    const open = v.button("Open in Claude")
    expect(open.disabled).toBe(true)
    expect(open.closest("[title]")?.getAttribute("title")).toBe("Claude Code isn’t connected on this Mac")
    expect(open.closest("[title]")).not.toBe(open)
    await v.click("Engine")
    expect(document.body.textContent).toContain("Official terminal not connected")
    act(() => v.push({ claude: "ready" }))
    expect(document.body.textContent).not.toContain("Official terminal not connected")
  })

  it("keeps ChatGPT connected while a task runs", async () => {
    const v = mount({ threads: [{ ...thread, status: "running" }], codexAccount: "ChatGPT Plus" })
    await v.click("Engine")
    expect(v.button("Disconnect").disabled).toBe(true)
  })

  it("offers only Decline for a question", () => {
    const v = mount({ threads: [{ ...waiting, approval: { id: "q", kind: "question", detail: "Which file should change?" } }] })
    expect(v.el.textContent).toContain("Codex asked a question")
    expect([...v.el.querySelectorAll("button")].some(b => b.textContent === "Allow once")).toBe(false)
    expect(v.button("Decline").disabled).toBe(false)
  })
  it("offers Connect again after a connected account is disconnected", async () => {
    const v = mount({ codex: "signedOut" })
    await v.click("Engine")
    await v.click("Connect ChatGPT")
    act(() => v.push({ codex: "ready", codexAccount: "ChatGPT Plus" }))
    v.send.mockImplementationOnce(async () => v.push({ codex: "signedOut", codexAccount: undefined }))
    await v.click("Disconnect")
    expect(document.body.textContent).not.toContain("Finish signing in")
    expect(v.button("Connect ChatGPT").disabled).toBe(false)
  })
})
