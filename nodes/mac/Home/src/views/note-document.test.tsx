// @vitest-environment happy-dom
import { act, useSyncExternalStore } from "react"
import { createRoot } from "react-dom/client"
import { redo, undo } from "@codemirror/commands"
import { EditorView } from "@codemirror/view"
import { afterEach, expect, it } from "vitest"
import { RemyClient } from "@/bridge/client"
import { Notebook, type Note } from "@/bridge/notes"
import { TooltipProvider } from "@/components/ui/tooltip"
import { RemyProvider } from "@/state"
import { NoteDocument } from "./note-document"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// happy-dom tells of a new selection while CodeMirror is still setting it; browsers tell afterwards
window.addEventListener("selectionchange", (e) => e.stopImmediatePropagation(), true)

let cleanup = () => {}
afterEach(() => cleanup())

async function open(patch: Partial<Note> = {}) {
  const note: Note = { id: "n1", version: 1, title: "Offsite ideas", body: "Book the cabin", links: [], createdAt: 1, editedAt: 1, pinned: false, trashed: false, ...patch }
  const book = new Notebook("s", async () => ({ notes: [note] }) as never)
  await book.load()
  const client = new RemyClient({ send() {}, subscribe: () => () => {} })
  const host = document.body.appendChild(document.createElement("div")), root = createRoot(host)
  cleanup = () => { act(() => root.unmount()); host.remove(); book.retire(); client.dispose() }
  const kept = () => book.get().notes.find((n) => n.id === "n1")!
  const Open = () => <NoteDocument note={useSyncExternalStore(book.subscribe, kept)} book={book} openNote={() => {}} localGraph={() => {}} reviewFacts={() => {}} />
  await act(async () => root.render(<TooltipProvider><RemyProvider client={client}><Open /></RemyProvider></TooltipProvider>))
  const title = host.querySelector<HTMLInputElement>("[aria-label='Note title']")!
  const view = EditorView.findFromDOM(host.querySelector<HTMLElement>(".cm-content")!)!
  act(() => title.focus())
  const press = (init: KeyboardEventInit) => {
    const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init })
    act(() => { title.dispatchEvent(event) })
    return event.defaultPrevented
  }
  const paste = (text: string) => {
    const event = Object.assign(new Event("paste", { bubbles: true, cancelable: true }), { clipboardData: { getData: () => text, files: [] } })
    act(() => { title.dispatchEvent(event) })
    return event.defaultPrevented
  }
  /** Backspace in the text. */
  const back = (init: KeyboardEventInit = {}) => act(() => { view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", keyCode: 8, bubbles: true, cancelable: true, ...init })) })
  const retitle = (value: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(title, value)
    title.dispatchEvent(new Event("input", { bubbles: true }))
  })
  /** The title and text on screen, once they are also what is kept. */
  const now = () => {
    const shown = [title.value, view.state.doc.toString()]
    expect([kept().title, kept().body]).toEqual(shown)
    return shown
  }
  return { title, view, press, paste, back, retitle, now }
}

it("moves from the title to the start of the text on Return", async () => {
  for (const patch of [{ version: 0, title: "", body: "" }, {}]) {
    const { view, press } = await open(patch)
    act(() => view.dispatch({ selection: { anchor: view.state.doc.length } }))
    expect(press({})).toBe(true)
    expect(document.activeElement).toBe(view.contentDOM)
    expect(view.state.selection.main.head).toBe(0)
    expect(view.state.doc.toString()).toBe(patch.body ?? "Book the cabin")
    cleanup()
  }
})

it("takes the words after the cursor down to the text on Return, and back up on Undo", async () => {
  const { title, view, press, now } = await open()
  title.setSelectionRange(8, 8)
  expect(press({})).toBe(true)
  expect(now()).toEqual(["Offsite ", "ideas\nBook the cabin"])
  expect(document.activeElement).toBe(view.contentDOM)
  expect(view.state.selection.main.head).toBe(0)
  act(() => { undo(view) })
  expect(now()).toEqual(["Offsite ideas", "Book the cabin"])
  expect(document.activeElement).toBe(title)
  expect(title.selectionStart).toBe(8)
  act(() => { redo(view) })
  expect(now()).toEqual(["Offsite ", "ideas\nBook the cabin"])
  expect(document.activeElement).toBe(view.contentDOM)
})

it("starts the text at the first word when he presses Return before a space", async () => {
  const { title, view, press, now } = await open()
  title.setSelectionRange(7, 7)
  press({})
  expect(now()).toEqual(["Offsite", "ideas\nBook the cabin"])
  act(() => { undo(view) })
  expect(now()).toEqual(["Offsite ideas", "Book the cabin"])
})

it("undoes what he typed in the text before it brings the words back", async () => {
  const { title, view, press, now } = await open({ body: "" })
  title.setSelectionRange(8, 8)
  press({})
  act(() => view.dispatch({ changes: { from: 0, insert: "More " }, userEvent: "input.type" }))
  act(() => { undo(view) })
  expect(now()).toEqual(["Offsite ", "ideas"])
  act(() => { undo(view) })
  expect(now()).toEqual(["Offsite ideas", ""])
})

it("brings the words back after a title he has changed since", async () => {
  const { title, view, press, retitle, now } = await open({ body: "" })
  title.setSelectionRange(8, 8)
  press({})
  retitle("Our offsite ")
  act(() => { undo(view) })
  expect(now()).toEqual(["Our offsite ideas", ""])
})

it("goes from the very start of the text to the end of the title on Backspace, and undoes from there", async () => {
  const { title, view, press, back, now } = await open()
  title.setSelectionRange(8, 8)
  press({})
  act(() => view.dispatch({ selection: { anchor: 0, head: 2 } }))
  back()
  expect(document.activeElement).toBe(view.contentDOM)
  act(() => { undo(view); view.dispatch({ selection: { anchor: 0 } }) })
  back({ repeat: true })
  expect(document.activeElement).toBe(view.contentDOM)
  back()
  expect(document.activeElement).toBe(title)
  expect(title.selectionStart).toBe(8)
  expect(now()).toEqual(["Offsite ", "ideas\nBook the cabin"])
  expect(press({ key: "Backspace", repeat: true })).toBe(true)
  expect(press({ key: "Backspace" })).toBe(false)
  expect(press({ key: "z", metaKey: true })).toBe(true)
  expect(now()).toEqual(["Offsite ideas", "Book the cabin"])
  expect(press({ key: "z", metaKey: true })).toBe(false)
  expect(press({ key: "z", metaKey: true, shiftKey: true })).toBe(true)
  expect(now()).toEqual(["Offsite ", "ideas\nBook the cabin"])
})

it("puts the first line he pastes in the title and the rest in the text", async () => {
  const { title, view, paste, now } = await open()
  title.setSelectionRange(8, 13)
  expect(paste("one line\n")).toBe(false)
  expect(paste("\r\nplans\r\n\r\nTheo drives\r\nAna cooks\r\n")).toBe(true)
  expect(now()).toEqual(["Offsite plans", "Theo drives\nAna cooks\nBook the cabin"])
  expect(view.state.selection.main.head).toBe("Theo drives\nAna cooks".length)
  act(() => { undo(view) })
  expect(now()).toEqual(["Offsite ideas", "Book the cabin"])
})

it("keeps every word of a first line too long for a title", async () => {
  const { paste, now } = await open({ title: "", body: "" })
  const long = "word ".repeat(80).trim()
  paste(long + "\nThe rest")
  const [title, body] = now()
  expect(title.length).toBeLessThanOrEqual(256)
  expect(title + " " + body).toBe(long + "\nThe rest")
})

it("leaves a note in the Trash as it is", async () => {
  const { title, press, paste, back, now } = await open({ trashed: true })
  title.setSelectionRange(8, 8)
  expect(press({})).toBe(false)
  expect(paste("a\nb")).toBe(false)
  back()
  expect(now()).toEqual(["Offsite ideas", "Book the cabin"])
})

it("stays in the title while Return only picks a word he is composing", async () => {
  const { title, press } = await open()
  expect(press({ isComposing: true })).toBe(false)
  expect(press({ keyCode: 229 })).toBe(false)
  expect(document.activeElement).toBe(title)
})
