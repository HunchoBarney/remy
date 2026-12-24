// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import type { CodeSnapshot } from "./code"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const modules = import.meta.glob(["./code.ts", "../views/code-home.tsx", "../views/code-chat.tsx", "../views/code/parts.ts"])

it("exposes local Chat and Home entry points without adding a Brain method", () => {
  expect(Object.keys(modules)).toEqual(expect.arrayContaining(["./code.ts", "../views/code-home.tsx", "../views/code-chat.tsx"]))
})

const state = (revision: number): CodeSnapshot => ({
  revision, codex: "ready", claude: "missing", modes: ["ask"],
  folders: [{ id: "store", name: "Store", branch: "main", path: "/example", mode: "ask" }],
  threads: [
    { id: "a", folderId: "store", title: "Cart", branch: "cart", status: "waiting", steps: [],
      approval: { id: "req", kind: "command", detail: "private command" } },
    { id: "b", folderId: "store", title: "Receipts", branch: "bill", status: "running", steps: [] },
    { id: "c", folderId: "store", title: "Returns", branch: "back", status: "completed", steps: [] },
  ],
})

it("does not replay an older snapshot or resend an uncertain action", async () => {
  const { LocalCode } = await modules["./code.ts"]() as typeof import("./code")
  const post = vi.fn().mockResolvedValueOnce(state(3)).mockResolvedValueOnce(state(2)).mockRejectedValue(new Error("lost"))
  const client = new LocalCode(post)
  await client.send({ type: "refresh" })
  await client.send({ type: "refresh" })
  expect(client.getSnapshot().revision).toBe(3)
  await expect(client.send({ type: "answer", threadId: "a", approvalId: "req", allow: true })).rejects.toThrow()
  expect(client.getSnapshot().offline).toBe(true)
  await expect(client.send({ type: "answer", threadId: "a", approvalId: "req", allow: true })).rejects.toThrow()
  expect(post).toHaveBeenCalledTimes(3)
})

it("waits for the Mac however long it takes, so he never gets back a message that may still go out", async () => {
  vi.useFakeTimers()
  try {
    const { LocalCode } = await modules["./code.ts"]() as typeof import("./code")
    const { actionsFor } = await modules["../views/code/parts.ts"]() as typeof import("../views/code/parts")
    let answer!: (s: CodeSnapshot) => void
    const post = vi.fn().mockResolvedValueOnce(state(3)).mockReturnValueOnce(new Promise(resolve => { answer = resolve }))
    const client = new LocalCode(post)
    await client.send({ type: "refresh" })
    const done = vi.fn()
    void actionsFor(client).run("a:message", { type: "message", threadId: "a", text: "Then docs", delivery: "queue" }).then(done)
    await vi.advanceTimersByTimeAsync(600_000)
    expect(done).not.toHaveBeenCalled()
    expect(client.getSnapshot().offline).toBeFalsy()
    answer(state(4))
    await vi.advanceTimersByTimeAsync(0)
    expect(done).toHaveBeenCalledWith(true)
    expect(post).toHaveBeenCalledTimes(2)
  } finally {
    vi.useRealTimers()
  }
})

it("keeps Stop available after cancelling native consent", async () => {
  const { LocalCode } = await modules["./code.ts"]() as typeof import("./code")
  const initial = state(5)
  initial.threads[0].turnId = "one"
  const post = vi.fn().mockResolvedValueOnce(initial).mockResolvedValueOnce({ ...initial, rejection: "Cancelled." })
    .mockResolvedValueOnce(state(6))
  const client = new LocalCode(post)
  await client.send({ type: "refresh" })
  await expect(client.send({ type: "answer", threadId: "a", approvalId: "req", allow: true })).rejects.toThrow("Cancelled")
  await client.send({ type: "stop", threadId: "a" })
  expect(post.mock.calls[2][0]).toMatchObject({ turnId: "one", command: { type: "stop" } })
})

it("revokes drafts, data, late replies and delayed decisions on Home identity change, not reconnect", async () => {
  const { LocalCode } = await modules["./code.ts"]() as typeof import("./code")
  let deliver!: (s: CodeSnapshot) => void
  const post = vi.fn().mockResolvedValueOnce(state(3)).mockReturnValueOnce(new Promise(resolve => { deliver = resolve }))
  const client = new LocalCode(post)
  let changed!: () => void
  const home = { state: { homeGeneration: 0 }, subscribe: (listener: () => void) => { changed = listener; return vi.fn() } }
  const detach = client.bindHome(home)
  await client.send({ type: "refresh" })
  client.openDraft("Old Home")
  changed()
  expect(client.getSnapshot().open?.draft).toBe("Old Home")
  const pending = client.send({ type: "refresh" })
  client.handoff = { nonce: 3, text: "Old revision", folderId: "store" }
  home.state.homeGeneration++
  changed()
  client.receive(state(6))
  expect(client.getSnapshot().open).toBeUndefined()
  expect(client.handoff).toBeUndefined()
  expect(client.getSnapshot().threads).toEqual([])
  await expect(client.send({ type: "answer", threadId: "a", approvalId: "req", allow: true })).rejects.toThrow()
  expect(post).toHaveBeenCalledTimes(2)
  const replacement = state(0)
  replacement.threads[0].title = "Another Home"
  post.mockResolvedValueOnce(replacement)
  await client.send({ type: "refresh" })
  deliver(state(5))
  await expect(pending).rejects.toThrow()
  expect(client.getSnapshot().threads[0].title).toBe("Another Home")
  expect(client.getSnapshot().revision).toBe(0)
  detach()
  const other = { ...home }
  const unbind = client.bindHome(other)
  expect(client.getSnapshot().threads).toEqual([])
  unbind()
})

it("follows the merged RemyClient reset contract: reconnect keeps Code, a new Home revokes it", async () => {
  const { LocalCode } = await modules["./code.ts"]() as typeof import("./code")
  const { RemyClient } = await import("./client")
  let receive!: (m: import("./types").Inbound) => void
  const home = new RemyClient({ send: () => {}, subscribe: f => { receive = f; return () => {} } })
  home.start()
  receive({ type: "settings", settings: { epoch: "one", account_key: "a", hotkey: "", apps: [] } })
  let deliver!: (s: CodeSnapshot) => void
  const post = vi.fn().mockResolvedValueOnce(state(4)).mockReturnValueOnce(new Promise(resolve => { deliver = resolve }))
  const client = new LocalCode(post)
  const unbind = client.bindHome(home)
  await client.send({ type: "refresh" })
  client.handoff = { nonce: 1, text: "Home A draft", folderId: "store" }
  receive({ type: "connection", state: "offline" })
  receive({ type: "connection", state: "online" })
  receive({ type: "settings", settings: { epoch: "one", account_key: "a", hotkey: "", apps: [] } })
  expect(client.getSnapshot().revision).toBe(4)
  expect(client.handoff?.text).toBe("Home A draft")
  const late = client.send({ type: "review", threadId: "c" })
  receive({ type: "snapshot.clear" })
  receive({ type: "settings", settings: { epoch: "two", account_key: "b", hotkey: "", apps: [] } })
  expect(client.handoff).toBeUndefined()
  expect(client.getSnapshot().threads).toEqual([])
  const b = state(1)
  b.threads[2] = { ...b.threads[2], title: "Home B returns", diff: undefined }
  post.mockResolvedValueOnce(b)
  await client.send({ type: "refresh" })
  deliver({ ...state(9), threads: state(9).threads.map(t => ({ ...t, diff: "Home A private diff" })) })
  await expect(late).rejects.toThrow()
  expect(client.getSnapshot().revision).toBe(1)
  expect(client.getSnapshot().threads[2].title).toBe("Home B returns")
  expect(JSON.stringify(client.getSnapshot())).not.toContain("Home A")
  unbind()
})

it("leaves only the displayed turn stoppable from Home when a reply is lost", async () => {
  const { LocalCode } = await modules["./code.ts"]() as typeof import("./code")
  const { CodeHome } = await modules["../views/code-home.tsx"]() as typeof import("../views/code-home")
  const snapshot = state(2)
  snapshot.threads[0].turnId = "one"
  const post = vi.fn().mockResolvedValueOnce(snapshot).mockRejectedValueOnce(new Error("lost"))
    .mockRejectedValueOnce(new Error("stop unconfirmed"))
  const client = new LocalCode(post)
  const el = document.createElement("div")
  const root = createRoot(el)
  try {
    await act(async () => root.render(<CodeHome client={client} section="decisions" openCode={vi.fn()} />))
    await act(async () => {
      await expect(client.send({ type: "answer", threadId: "a", approvalId: "req", allow: false })).rejects.toThrow()
    })
    expect(client.getSnapshot().offline).toBe(true)
    const stop = el.querySelector<HTMLButtonElement>('[aria-label="Stop Cart"]')
    expect(stop).not.toBeNull()
    await act(async () => stop!.click())
    expect(post.mock.calls[2][0]).toMatchObject({ turnId: "one", command: { type: "stop", threadId: "a" } })
    expect(client.getSnapshot().threads[0].status).toBe("waiting")
    await expect(client.send({ type: "stop", threadId: "unknown" })).rejects.toThrow()
    await act(async () => {
      client.receive({ ...state(3), threads: [{ ...snapshot.threads[0], turnId: "replacement" }] })
      stop!.click()
    })
    expect(post).toHaveBeenCalledTimes(3)
  } finally {
    await act(async () => root.unmount())
  }
})

it("keeps Chat drafts local, opens the right thread and stops only active work", async () => {
  const { codeClient } = await modules["./code.ts"]() as typeof import("./code")
  const { CodeHome } = await modules["../views/code-home.tsx"]() as typeof import("../views/code-home")
  const { UseInCode } = await modules["../views/code-chat.tsx"]() as typeof import("../views/code-chat")
  const brain = vi.fn()
  const postMessage = vi.fn().mockResolvedValue(state(1))
  Object.assign(window, { webkit: { messageHandlers: { remy: { postMessage: brain }, remyCode: { postMessage } } } })
  const openCode = vi.fn()
  const container = document.createElement("div")
  const root = createRoot(container)
  try {
    await act(async () => root.render(<>
      <UseInCode text="Check the cart" openCode={openCode} />
      <UseInCode text=" " openCode={openCode} />
      {(["working", "decisions", "ready"] as const).map(section =>
        <section key={section}><CodeHome section={section} openCode={openCode} /></section>)}
    </>))
    const sections = container.querySelectorAll("section")
    expect(sections[0].textContent).toContain("Receipts")
    expect(sections[1].textContent).toContain("Cart")
    expect(sections[2].textContent).toContain("Returns")
    expect(container.textContent).not.toContain("private command")
    expect(container.textContent?.match(/Use in Code/g)).toHaveLength(1)
    await act(async () => container.querySelector("button")!.click())
    expect(codeClient.getSnapshot().open?.draft).toBe("Check the cart")
    await act(async () => sections[1].querySelector<HTMLElement>("[data-press-row]")!.click())
    expect(codeClient.getSnapshot().open).toMatchObject({ threadId: "a" })
    expect(openCode).toHaveBeenCalledTimes(2)
    await act(async () => {
      const stop = sections[0].querySelector<HTMLButtonElement>('[aria-label="Stop Receipts"]')!
      stop.click()
      stop.click()
    })
    expect(openCode).toHaveBeenCalledTimes(2)
    expect(postMessage.mock.calls.map(([request]) => request.command)).toEqual([
      { type: "refresh" }, { type: "stop", threadId: "b" },
    ])
    expect(brain).not.toHaveBeenCalled()
    expect(localStorage.length).toBe(0)
  } finally {
    await act(async () => root.unmount())
    Reflect.deleteProperty(window, "webkit")
  }
})

it("says Code isn't connected on this Mac until a host answers, instead of Offline", async () => {
  const { LocalCode } = await modules["./code.ts"]() as typeof import("./code")
  const { CodeView } = await import("../views/code")
  const client = new LocalCode()
  const el = document.createElement("div")
  const root = createRoot(el)
  try {
    await act(async () => root.render(<CodeView client={client} />))
    expect(el.textContent).toContain("Code isn’t connected on this Mac.")
    expect(el.textContent).not.toContain("Offline")
    expect([...el.querySelectorAll("button")].some(b => b.textContent?.includes("Refresh"))).toBe(false)
    const post = vi.fn(async ({ command }: { command: { type: string } }) => {
      if (command.type === "wake" || post.mock.calls.filter(([r]) => r.command.type === "refresh").length === 1) return state(1)
      throw new Error("lost")
    })
    const hosted = new LocalCode(post)
    await act(async () => root.render(<CodeView client={hosted} />))
    expect(el.textContent).not.toContain("isn’t connected")
    await act(async () => {
      await expect(hosted.send({ type: "refresh" })).rejects.toThrow()
    })
    expect(el.textContent).toContain("Offline")
  } finally {
    await act(async () => root.unmount())
  }
})

it("refreshes as soon as the Mac attaches Code to an open page", async () => {
  const { codeClient } = await modules["./code.ts"]() as typeof import("./code")
  const postMessage = vi.fn().mockResolvedValue(state(4))
  Object.assign(window, { webkit: { messageHandlers: { remyCode: { postMessage } } } })
  try {
    window.dispatchEvent(new Event("remy:code-ready"))
    await vi.waitFor(() => expect(codeClient.getSnapshot().revision).toBe(4))
    expect(postMessage.mock.calls.map(([request]) => request.command)).toEqual([{ type: "refresh" }])
  } finally {
    Reflect.deleteProperty(window, "webkit")
  }
})

it("takes fresh Mac sessions after Code reattaches to a page that saw a later revision", async () => {
  const { codeClient } = await modules["./code.ts"]() as typeof import("./code")
  const postMessage = vi.fn().mockResolvedValueOnce(state(7)).mockResolvedValue(state(0))
  Object.assign(window, { webkit: { messageHandlers: { remyCode: { postMessage } } } })
  try {
    window.dispatchEvent(new Event("remy:code-ready"))
    await vi.waitFor(() => expect(codeClient.getSnapshot().revision).toBe(7))
    window.dispatchEvent(new Event("remy:code-ready"))
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(codeClient.getSnapshot().revision).toBe(0))
    codeClient.receive(state(1))
    expect(codeClient.getSnapshot().revision).toBe(1)
  } finally {
    Reflect.deleteProperty(window, "webkit")
  }
})

it("wakes the Mac's Code engine only while the Code surface is open, again after a reattach, and never goes offline over it", async () => {
  const { LocalCode } = await modules["./code.ts"]() as typeof import("./code")
  const post = vi.fn().mockResolvedValue(state(1))
  const client = new LocalCode(post)
  await client.send({ type: "refresh" })
  expect(post.mock.calls.map(([request]) => request.command.type)).toEqual(["refresh"])
  post.mockRejectedValueOnce(new Error("busy"))
  await client.wake()
  expect(client.getSnapshot().offline).toBeFalsy()
  await client.reattached()
  expect(post.mock.calls.map(([request]) => request.command.type)).toEqual(["refresh", "wake", "refresh", "wake"])
  client.sleep()
  await client.reattached()
  expect(post.mock.calls.map(([request]) => request.command.type)).toEqual(["refresh", "wake", "refresh", "wake", "refresh"])
})

it("forgets what the Code view kept when Home changes identity", async () => {
  const { LocalCode } = await modules["./code.ts"]() as typeof import("./code")
  const listeners = new Set<() => void>()
  const home = { state: { homeGeneration: 1 } as object, subscribe: (fn: () => void) => { listeners.add(fn); return () => listeners.delete(fn) } }
  const client = new LocalCode(vi.fn().mockResolvedValue(state(1)))
  client.bindHome(home)
  client.kept.drafts["new:store"] = "Unsent"
  client.kept.signingIn = true
  listeners.forEach(fn => fn())
  expect(client.kept.drafts["new:store"]).toBe("Unsent")
  home.state = { homeGeneration: 2 }
  listeners.forEach(fn => fn())
  expect(client.kept).toEqual({ drafts: {} })
})
