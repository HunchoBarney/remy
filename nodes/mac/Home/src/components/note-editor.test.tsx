// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { EditorView } from "@codemirror/view"
import type { Window as TestWindow } from "happy-dom"
import { afterEach, expect, it, vi } from "vitest"
import { NoteEditor } from "./note-editor"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
let cleanup: () => void
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function setup(initial: string) {
  const host = document.createElement("div")
  document.body.append(host)
  const root = createRoot(host)
  cleanup = () => { act(() => root.unmount()); host.remove() }
  const onChange = vi.fn()
  const onSelection = vi.fn()
  const render = (body: string, readOnly = false, key = "a") =>
    act(() => root.render(<NoteEditor key={key} body={body} onChange={onChange} onSelection={onSelection} readOnly={readOnly} />))
  render(initial)
  const view = EditorView.findFromDOM(host.querySelector(".cm-content")!)!
  const select = (anchor: number, head: number) => act(() => view.dispatch({ selection: { anchor, head } }))
  const click = (label: string) => act(() => {
    const button = host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!
    button.focus()
    button.click()
  })
  const paste = (file: File) => {
    const transfer = new DataTransfer()
    transfer.items.add(file)
    const event = new ClipboardEvent("paste", { clipboardData: transfer, cancelable: true, bubbles: true })
    act(() => { view.contentDOM.dispatchEvent(event) })
    expect(event.defaultPrevented).toBe(true)
  }
  return { host, view, render, select, click, onChange, onSelection, paste }
}

it("renders only local raster images and keeps their payload out of Remember this", () => {
  const body = `Draft\n![Study](${png})\nDone`
  const { host, select, onSelection } = setup(body)
  select(0, body.length)
  expect(onSelection).toHaveBeenLastCalledWith("Draft\n\nDone")
  expect(host.querySelector<HTMLImageElement>("img[src]")?.src).toBe(png)
  expect(host.textContent).not.toContain("base64")
  select(body.indexOf("iVBOR"), body.length - 7)
  expect(onSelection).toHaveBeenLastCalledWith("")
})

it("never interprets HTML, JavaScript, remote or mislabeled image URLs", () => {
  const svg = btoa('<svg xmlns="http://www.w3.org/2000/svg"/>')
  const body = [
    '<img src="https://example.invalid/pixel"><script>alert(1)</script>',
    "![Tracking](https://example.invalid/track)",
    "[Open](javascript:alert(1))",
    `![Vector](data:image/svg+xml;base64,${svg})`,
    `![Fake](data:image/png;base64,${svg})`,
    `![Wrong type](${png.replace("png", "jpeg")})`,
  ].join("\n\n")
  const { host } = setup(body)
  expect(host.querySelector("img[src],script,svg:not(.lucide),a[href]")).toBeNull()
})

function study() {
  const bytes = Uint8Array.from(atob(png.split(",")[1]), char => char.charCodeAt(0))
  return new File([bytes], "study.png", { type: "image/png" })
}

it("pastes a local file as portable Markdown at the caret", async () => {
  const { host, paste, select, onChange } = setup("A B")
  select(2, 2)
  paste(study())
  await vi.waitFor(() => expect(onChange).toHaveBeenCalledWith(`A ![Image](${png})B`))
  expect(host.querySelector("img[src]")?.getAttribute("src")).toBe(png)
})

it("uses the same validation and local encoding from the file picker", async () => {
  const { host, onChange } = setup("")
  const input = host.querySelector<HTMLInputElement>('input[type="file"]')!
  const transfer = new DataTransfer()
  transfer.items.add(study())
  input.files = transfer.files
  act(() => { input.dispatchEvent(new Event("change", { bubbles: true })) })
  await vi.waitFor(() => expect(onChange).toHaveBeenCalledWith(`![Image](${png})`))
})

it.each([
  [new File(["<svg/>"], "bad.svg", { type: "image/svg+xml" }), "PNG"],
  [new File(["<svg/>"], "fake.png", { type: "image/png" }), "Invalid"],
  [new File([new Uint8Array(1024 * 1024 + 1)], "large.webp", { type: "image/webp" }), "1 MB"],
] as const)("rejects invalid and oversized images without changing the note: %s", async (file, message) => {
  const { host, onChange, paste } = setup("Keep")
  await act(async () => {
    paste(file)
    await (window as unknown as TestWindow).happyDOM.waitUntilComplete()
  })
  expect(host.querySelector('[role="alert"]')?.textContent).toContain(message)
  expect(onChange).not.toHaveBeenCalled()
  expect(host.querySelector("img[src]")).toBeNull()
})

it("refuses text over 4 MiB by UTF-8 byte length", () => {
  const { view, onChange, host } = setup("Keep")
  act(() => view.dispatch({ changes: { from: 0, insert: "é".repeat(2 * 1024 * 1024) } }))
  expect(view.state.doc.toString()).toBe("Keep")
  expect(onChange).not.toHaveBeenCalled()
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("4 MB")
})

it("toggles a Markdown task without treating code examples as checkboxes", () => {
  const { host, onChange } = setup("- [ ] First\n\n```\n- [ ] Code\n```")
  const boxes = host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')
  expect(boxes).toHaveLength(1)
  act(() => boxes[0].click())
  expect(onChange).toHaveBeenCalledWith("- [x] First\n\n```\n- [ ] Code\n```")
})

it("keeps the editor and selection through formatting, blur and autosave", () => {
  const { host, select, onChange, onSelection, render, view, click } = setup("Before after")
  select(0, 6)
  expect(host.querySelector('[aria-label="Bold"]')).not.toBeNull()
  click("Bold")
  expect(onChange).toHaveBeenCalledWith("**Before** after")
  render("**Before** after")
  expect(EditorView.findFromDOM(host.querySelector(".cm-content")!)).toBe(view)
  act(() => view.contentDOM.blur())
  expect(onSelection).toHaveBeenLastCalledWith("Before")
  click("Bold")
  expect(onChange).toHaveBeenLastCalledWith("Before after")
})

it("converts selected lines into headings, bullets and tasks without stacking prefixes", () => {
  const { select, click, onChange, host } = setup("Draft\nReview\nShip")
  select(0, 12)
  click("Heading")
  expect(onChange).toHaveBeenLastCalledWith("## Draft\n## Review\nShip")
  click("Bulleted list")
  expect(onChange).toHaveBeenLastCalledWith("- Draft\n- Review\nShip")
  click("Checklist")
  expect(onChange).toHaveBeenLastCalledWith("- [ ] Draft\n- [ ] Review\nShip")
  expect(host.querySelectorAll('input[type="checkbox"]')).toHaveLength(2)
})

it("keeps link labels selected without creating a browser navigation target", () => {
  const { select, click, onChange, onSelection, host } = setup("Study")
  select(0, 5)
  click("Add link")
  const form = host.querySelector("form")!
  const input = form.querySelector("input")!
  input.value = "https://example.invalid/study"
  act(() => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })) })
  expect(onChange).toHaveBeenCalledWith("[Study](https://example.invalid/study)")
  expect(onSelection).toHaveBeenLastCalledWith("Study")
  expect(host.querySelector(".cm-content")?.textContent).toBe("Study")
  expect(host.querySelector("[href]")).toBeNull()
})

it("does not paste into another note when image decoding finishes later", async () => {
  let finish!: () => void
  const decoded = new Promise<void>(resolve => { finish = resolve })
  const decode = vi.spyOn(HTMLImageElement.prototype, "decode").mockReturnValue(decoded)
  const { paste, onChange, render, host } = setup("First")
  paste(study())
  await vi.waitFor(() => expect(decode).toHaveBeenCalled())
  render("Second", false, "second")
  await act(async () => { finish() })
  expect(onChange).not.toHaveBeenCalled()
  expect(host.querySelector(".cm-content")?.textContent).toBe("Second")
})

it("locks the same view when trashed and discards history when the key changes", () => {
  const { host, view, render, click, select, onChange } = setup("- [ ] Read")
  select(6, 10)
  click("Italic")
  render("- [ ] *Read*", true)
  expect(view.contentDOM.contentEditable).toBe("false")
  expect(host.querySelector<HTMLButtonElement>('[aria-label="Bold"]')).toBeNull()
  expect(host.querySelector<HTMLInputElement>('input[type="checkbox"]')?.disabled).toBe(true)
  expect(onChange).toHaveBeenCalledTimes(1)
  render("Restored", false, "b")
  const next = EditorView.findFromDOM(host.querySelector(".cm-content")!)!
  expect(next).not.toBe(view)
  expect(next.state.doc.toString()).toBe("Restored")
})
