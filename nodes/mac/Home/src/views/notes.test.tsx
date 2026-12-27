// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import { useNotebook, type Notebook, type NotesReply, type NotesRequest } from "@/bridge/notes"
import type { Inbound, Outbound } from "@/bridge/types"
import { RemyProvider } from "@/state"
import { TooltipProvider } from "@/components/ui/tooltip"
import { previewNotes } from "@/bridge/preview-notes"
import { NotesView } from "./notes"
import { Memory } from "./memory"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function setup() {
  const sent: Outbound[] = []
  let receive!: (message: Inbound) => void
  const client = new RemyClient({ send: message => sent.push(message), subscribe(fn) { receive = fn; return () => {} } })
  client.start()
  receive({ type: "connection", state: "online" })
  receive({ type: "memory", facts: [{ id: "fact-1", source: "saved", kind: "note", text: "Preserve the order ID", at: 1 }], learning: false })
  return { client, sent, receive }
}

it("distinguishes saved facts and offers a local copy without mutating Memory", async () => {
  const { client, sent } = setup()
  const container = document.createElement("div")
  const root = createRoot(container)
  const copy = vi.fn()
  const props = { onMakeNote: copy }
  try {
    await act(async () => root.render(<RemyProvider client={client}><Memory {...props} /></RemyProvider>))
    expect(container.textContent).toContain("Saved")
    const button = Array.from(container.querySelectorAll("button")).find(b => b.textContent.includes("Make a note"))
    await act(async () => button!.click())
    expect(copy).toHaveBeenCalledWith("Preserve the order ID")
    expect(sent.filter(m => m.type === "memory.update" || m.type === "memory.forget")).toEqual([])
  } finally {
    act(() => root.unmount())
    client.dispose()
  }
})

it("removes the previous person's facts and local session on sign-out", () => {
  const { client, receive } = setup()
  receive({ type: "settings", settings: { epoch: "a", account_key: "a", hotkey: "", apps: [] } })
  receive({ type: "snapshot.clear" })
  expect(client.state.facts).toEqual([])
  expect(client.state.settings?.account_key).toBeFalsy()
  client.dispose()
})

it("finds a saved link from Ask Remy locally without sending the lookup to Brain", async () => {
  const { client, sent } = setup()
  const find = vi.fn((event: Event) => event.preventDefault())
  window.addEventListener("remy:find-note", find)
  try {
    client.setComposerDraft("Where is that Instagram inspiration link I saved?")
    const done = client.submitDraft()
    expect(find).toHaveBeenCalledOnce()
    expect((find.mock.calls[0][0] as CustomEvent).detail).toBe("instagram inspiration")
    expect(sent.some(m => m.type === "request")).toBe(false)
    await done
    expect(client.state.composerDraft).toBe("")
  } finally {
    window.removeEventListener("remy:find-note", find)
    client.dispose()
  }
})

it("sends a request to open the Notes app to Brain instead of searching notes", async () => {
  const { client, sent } = setup()
  const find = vi.fn((event: Event) => event.preventDefault())
  window.addEventListener("remy:find-note", find)
  try {
    void client.submitDraft("Open the Notes app")
    expect(find).not.toHaveBeenCalled()
    expect(sent.some(m => m.type === "request" && m.text === "Open the Notes app")).toBe(true)
  } finally {
    window.removeEventListener("remy:find-note", find)
    client.dispose()
  }
})

it("does not acknowledge saving an excerpt from an unrelated Memory list", async () => {
  const { client, receive, sent } = setup()
  const result = client.write({ type: "memory.remember", text: "One line", session: "a" }, "remember", "memory")
  const id = (sent.at(-1) as { id: string }).id
  receive({ type: "memory", id, facts: [], learning: false })
  expect(client.state.writing.remember).toBe(true)
  receive({ type: "memory", id, facts: [], learning: false, remembered: "fact-2" })
  expect((await result)?.remembered).toBe("fact-2")
  client.dispose()
})

it("ignores a delayed remember receipt from before a Home reset, even with the same fact id", async () => {
  const { client, receive, sent } = setup()
  const home = (id: string) => receive({ type: "settings", settings: { epoch: id, account_key: id, hotkey: "", apps: [] } })
  home("a")
  const pending = client.write({ type: "memory.remember", text: "Previous home", session: "a" }, "remember", "memory")
  const id = (sent.at(-1) as { id: string }).id
  receive({ type: "snapshot.clear" })
  home("b")
  const fact = { id: "fact-1", source: "saved", kind: "note", text: "Current home", at: 1 } as const
  receive({ type: "memory", facts: [fact], learning: false })
  receive({ type: "memory", id, facts: [{ ...fact, text: "Previous home" }], learning: false, remembered: fact.id })
  expect(await pending).toBeUndefined()
  expect(client.state.facts).toEqual([fact])
  client.dispose()
})

it("keeps a notebook on reconnect but retires drafts, timers and in-flight saves across a reset", async () => {
  const { client, receive } = setup()
  const root = createRoot(document.createElement("div"))
  let notebook!: Notebook
  function Reader() {
    notebook = useNotebook().book
    return null
  }
  const home = (id: string) => receive({ type: "settings", settings: { epoch: id, account_key: id, notes_session: "session", hotkey: "", apps: [] } })
  const note = { id: "shared", title: "A", body: "", version: 1, createdAt: 1, editedAt: 1, links: [], pinned: false, trashed: false }
  let settle!: (reply: NotesReply) => void
  const delayed = new Promise<NotesReply>(done => { settle = done })
  const send = vi.fn(async ({ request }: { request: NotesRequest }) => {
    if (request.op === "list") return { notes: [{ ...note, title: client.state.settings?.account_key ?? "" }] }
    return delayed
  })
  window.webkit = { messageHandlers: { remy: { postMessage() {} }, remyNotes: { postMessage: send } } }
  try {
    home("a")
    await act(async () => root.render(<RemyProvider client={client}><Reader /></RemyProvider>))
    const previous = notebook
    act(() => {
      previous.edit(note.id, { title: "First edit" })
      receive({ type: "connection", state: "offline" })
      receive({ type: "connection", state: "online" })
    })
    expect(notebook).toBe(previous)
    expect(notebook.get().notes[0].title).toBe("First edit")
    let pending!: Promise<void>
    act(() => {
      pending = previous.save(note.id)
      previous.edit(note.id, { title: "Second edit" })
      previous.create("Never send this after reset")
    })
    await act(async () => {
      receive({ type: "snapshot.clear" })
      home("b")
    })
    expect(notebook).not.toBe(previous)
    settle({ note: { ...note, title: "First edit", version: 2 } })
    await act(async () => { await pending })
    expect(notebook.get().notes).toEqual([{ ...note, title: "b" }])
    expect(previous.get().notes).toEqual([])
    expect(await window.remyFlushNotes?.()).toBe(true)
    expect(send.mock.calls.map(([{ request }]) => request.op)).toEqual(["list", "save", "list"])
  } finally {
    act(() => root.unmount())
    client.dispose()
    delete window.webkit
    delete window.remyFlushNotes
  }
})

it("restores one of two notes offline and deletes only the confirmed note, never its saved fact", async () => {
  const { client, sent, receive } = setup()
  const host = document.body.appendChild(document.createElement("div"))
  const root = createRoot(host)
  let book!: Notebook
  function Reader() {
    book = useNotebook().book
    return <NotesView />
  }
  const bridge = previewNotes()
  const send = vi.fn(({ request }: { request: NotesRequest }) => bridge(request))
  const deletes = () => send.mock.calls.filter(([{ request }]) => request.op === "delete")
  const button = (name: string) => [...document.querySelectorAll("button")].find(b => b.textContent === name)!
  const click = async (name: string) => act(async () => button(name).click())
  const title = "👩🏽‍💻 王秀英 · https://example.com/workspaces/acme/projects/q3-launch/docs/9f8e7d6c5b4a?tab=comments&filter=unresolved"
  window.webkit = { messageHandlers: { remy: { postMessage() {} }, remyNotes: { postMessage: send } } }
  try {
    receive({ type: "settings", settings: { epoch: "a", account_key: "a", notes_session: "session", hotkey: "", apps: [] } })
    receive({ type: "connection", state: "offline" })
    const facts = client.state.facts
    expect(facts).toHaveLength(1)
    await act(async () => root.render(<RemyProvider client={client}><TooltipProvider><Reader /></TooltipProvider></RemyProvider>))
    let keep!: string, remove!: string
    await act(async () => {
      keep = book.create("Keep this")
      remove = book.create("Preserve the order ID")
      book.edit(remove, { title })
      await book.flush()
      book.edit(keep, { trashed: true, pinned: true })
      book.edit(remove, { trashed: true })
      await book.flush()
    })
    await click("Trash")
    await click("Delete permanently…")
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Keep this")
    await act(async () => { [...host.querySelectorAll("button")].find(b => b.textContent.includes(title))!.click() })
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    await act(async () => { [...host.querySelectorAll("button")].find(b => b.textContent.includes("Keep this"))!.click() })
    await click("Restore")
    await act(async () => { await book.flush() })
    await click("Delete permanently…")
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(title)
    await click("Cancel")
    expect(deletes()).toHaveLength(0)
    expect(book.get().notes.find(n => n.id === remove)?.trashed).toBe(true)
    await click("Delete permanently…")
    await click("Delete permanently")
    expect(deletes()).toHaveLength(1)
    expect(host.textContent).toContain("Trash is empty")
    expect(await bridge({ op: "history", id: remove })).toEqual({ notes: [], missing: true })
    await click("All notes")
    expect(host.textContent).toContain("Keep this")
    expect(book.get().notes.find(n => n.id === keep)?.trashed).toBe(false)
    expect(client.state.facts).toEqual(facts)
    expect(sent.some(m => m.type === "memory.update" || m.type === "memory.forget")).toBe(false)
  } finally {
    act(() => root.unmount())
    host.remove()
    client.dispose()
    delete window.webkit
    delete window.remyFlushNotes
  }
})

it("shows the newer body after another writer restores, edits and trashes the same note before confirmation", async () => {
  const { client, receive } = setup()
  const host = document.body.appendChild(document.createElement("div"))
  const root = createRoot(host)
  const old = { id: "same", title: "Packing list", body: "Blue jacket", version: 2, createdAt: 1, editedAt: 2, links: [], pinned: false, trashed: true }
  const newer = { ...old, version: 5, editedAt: 5, body: "Keep the green jacket" }
  const sent: NotesRequest[] = []
  const send = async ({ request }: { request: NotesRequest }): Promise<NotesReply> => {
    if (request.op === "list") return { notes: [old], canDelete: true }
    if (request.op === "history") return { notes: [newer, old], missing: false }
    sent.push(request)
    if (request.op === "delete" && request.note.version === newer.version) return { deleted: newer.id, version: newer.version }
    return { error: "conflict" }
  }
  const click = async (name: string) => act(async () => [...document.querySelectorAll("button")].find(b => b.textContent === name)!.click())
  const body = () => host.querySelector(".cm-content")?.textContent
  window.webkit = { messageHandlers: { remy: { postMessage() {} }, remyNotes: { postMessage: send } } }
  try {
    receive({ type: "settings", settings: { epoch: "a", account_key: "a", notes_session: "session", hotkey: "", apps: [] } })
    await act(async () => root.render(<RemyProvider client={client}><TooltipProvider><NotesView /></TooltipProvider></RemyProvider>))
    await click("Trash")
    expect(body()).toBe(old.body)
    await click("Delete permanently…")
    await click("Delete permanently")
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(body()).toBe(newer.body)
    expect(sent).toEqual([{ op: "delete", note: old }])
    await click("Delete permanently…")
    expect(body()).toBe(newer.body)
    expect(sent).toHaveLength(1)
    await click("Delete permanently")
    expect(sent).toEqual([{ op: "delete", note: old }, { op: "delete", note: newer }])
    expect(host.textContent).toContain("Trash is empty")
  } finally {
    act(() => root.unmount())
    host.remove()
    client.dispose()
    delete window.webkit
    delete window.remyFlushNotes
  }
})
