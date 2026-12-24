// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { EditorView } from "@codemirror/view"
import { afterEach, expect, it } from "vitest"
import { RemyClient } from "@/bridge/client"
import { Notebook, type Note } from "@/bridge/notes"
import { TooltipProvider } from "@/components/ui/tooltip"
import { RemyProvider } from "@/state"
import { NoteDocument } from "./note-document"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let cleanup = () => {}
afterEach(() => cleanup())

async function open(patch: Partial<Note> = {}) {
  const note: Note = { id: "n1", version: 1, title: "Offsite ideas", body: "Book the cabin", links: [], createdAt: 1, editedAt: 1, pinned: false, trashed: false, ...patch }
  const book = new Notebook("s", async () => ({ notes: [note] }) as never)
  await book.load()
  const client = new RemyClient({ send() {}, subscribe: () => () => {} })
  const host = document.body.appendChild(document.createElement("div")), root = createRoot(host)
  cleanup = () => { act(() => root.unmount()); host.remove(); book.retire(); client.dispose() }
  await act(async () => root.render(<TooltipProvider><RemyProvider client={client}><NoteDocument note={note} book={book} openNote={() => {}} localGraph={() => {}} reviewFacts={() => {}} /></RemyProvider></TooltipProvider>))
  const title = host.querySelector<HTMLInputElement>("[aria-label='Note title']")!
  const view = EditorView.findFromDOM(host.querySelector<HTMLElement>(".cm-content")!)!
  act(() => title.focus())
  const press = (init: KeyboardEventInit) => {
    const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init })
    act(() => { title.dispatchEvent(event) })
    return event.defaultPrevented
  }
  return { title, view, press }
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

it("stays in the title while Return only picks a word he is composing", async () => {
  const { title, press } = await open()
  expect(press({ isComposing: true })).toBe(false)
  expect(press({ keyCode: 229 })).toBe(false)
  expect(document.activeElement).toBe(title)
})
