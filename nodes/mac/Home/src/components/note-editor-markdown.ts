import { syntaxTree } from "@codemirror/language"
import { EditorState, StateEffect, StateField, type Range } from "@codemirror/state"
import { Decoration, EditorView, WidgetType } from "@codemirror/view"

const imageLimit = 1024 * 1024
export const imageTypes = "image/png,image/jpeg,image/webp"
export const overLimit = StateEffect.define<null>()
export const limitBody = EditorState.transactionFilter.of(tr => {
  const limit = 4 * 1024 * 1024
  if (tr.docChanged && tr.newDoc.length > limit / 3 &&
    (tr.newDoc.length > limit || new TextEncoder().encode(tr.newDoc.toString()).length > limit)) {
    return { effects: overLimit.of(null) }
  }
  return tr
})

function localImage(uri: string) {
  const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(uri)
  if (!match) return false
  const [, format, payload] = match
  const bytes = payload.length * 3 / 4 - (payload.endsWith("==") ? 2 : payload.endsWith("=") ? 1 : 0)
  if (bytes < 12 || bytes > imageLimit || payload.length % 4) return false
  const header = atob(payload.slice(0, 16))
  if (format === "png") return header.startsWith("\x89PNG\r\n\x1a\n")
  if (format === "jpeg") return header.startsWith("\xff\xd8\xff")
  return header.startsWith("RIFF") && header.endsWith("WEBP")
}

export async function attachImage(view: EditorView, file: File) {
  if (file.size > imageLimit) throw new Error("Choose an image of 1 MB or less.")
  if (!imageTypes.split(",").includes(file.type)) throw new Error("Choose a PNG, JPEG or WebP image.")
  const { doc, selection } = view.state
  const uri = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(new Error("Couldn’t read this file."))
    reader.readAsDataURL(file)
  })
  if (!localImage(uri)) throw new Error("Invalid image. Choose a PNG, JPEG or WebP.")
  const image = new Image()
  image.src = uri
  await image.decode().catch(() => { throw new Error("Couldn’t open this image.") })
  if (view.state.readOnly || !view.dom.isConnected) return
  if (doc !== view.state.doc || !selection.eq(view.state.selection)) throw new Error("Note changed. Attach the image again.")
  view.dispatch(view.state.replaceSelection(`![Image](${uri})`))
  view.focus()
}

export function selectedText(state: EditorState) {
  const { from, to } = state.selection.main
  if (from === to) return ""
  const start = state.doc.lineAt(from).from
  const text = state.sliceDoc(start, state.doc.lineAt(to).to)
  const data = /(?:!\[[^\]\n]{0,512}\]\()?data:[^\s)]+\)?/gi
  let result = "", cursor = from - start
  for (const match of text.matchAll(data)) {
    if (match.index >= to - start) break
    if (!match[0].includes(",")) continue
    result += text.slice(cursor, match.index)
    cursor = Math.max(cursor, match.index + match[0].length)
  }
  return result + text.slice(cursor, to - start)
}

class Photo extends WidgetType {
  constructor(readonly uri: string, readonly alt: string) { super() }
  eq(other: Photo) { return this.uri === other.uri && this.alt === other.alt }
  toDOM(view: EditorView) {
    const image = document.createElement("img")
    image.alt = this.alt || "Image"
    image.className = "note-photo"
    image.draggable = false
    image.onload = () => view.requestMeasure()
    image.src = this.uri
    return image
  }
}

class Check extends WidgetType {
  constructor(readonly checked: boolean, readonly label: string, readonly disabled: boolean) { super() }
  eq(other: Check) {
    return this.checked === other.checked && this.label === other.label && this.disabled === other.disabled
  }
  toDOM(view: EditorView) {
    const box = document.createElement("input")
    box.type = "checkbox"
    box.checked = this.checked
    box.disabled = this.disabled
    box.className = "note-check"
    box.setAttribute("aria-label", this.label || "Checklist item")
    box.onchange = () => {
      if (view.state.readOnly) return
      const start = view.posAtDOM(box)
      const marker = view.state.sliceDoc(start, start + 20).match(/^(?:[-+*]|\d+[.)])\s+\[[ xX]\]/)
      if (!marker) return
      const from = start + marker[0].length - 2
      view.dispatch({ changes: { from, to: from + 1, insert: box.checked ? "x" : " " } })
    }
    return box
  }
}

function renderMarkdown(state: EditorState) {
  const marks: Range<Decoration>[] = []
  const atoms: Range<Decoration>[] = []
  const mark = (from: number, to: number, style: string) => {
    if (to > from) marks.push(Decoration.mark({ class: `note-${style}` }).range(from, to))
  }
  const replace = (from: number, to: number, widget?: WidgetType) =>
    atoms.push(Decoration.replace({ widget }).range(from, to))
  syntaxTree(state).iterate({
    enter({ name, from, to, node }) {
      if (name === "Task") {
        const end = from + 3
        const checked = state.sliceDoc(from + 1, from + 2) !== " "
        const label = state.sliceDoc(end, Math.min(to, end + 100)).trim()
        marks.push(Decoration.line({ class: "note-task" }).range(state.doc.lineAt(from).from))
        replace(node.parent!.from, end, new Check(checked, label, state.readOnly))
        if (checked) mark(end + 1, to, "done")
      } else if (name === "ListMark") {
        if (node.nextSibling?.name !== "Task") mark(from, to, "bullet")
      } else if (name === "Image") {
        const url = node.getChild("URL")
        if (!url) return false
        const uri = state.sliceDoc(url.from, url.to)
        if (localImage(uri)) replace(from, to, new Photo(uri, state.sliceDoc(from + 2, url.from - 2)))
        return false
      } else if (name.startsWith("ATXHeading")) {
        mark(from, to, "heading")
        replace(from, Math.min(to, node.firstChild!.to + 1))
      } else if (name === "Emphasis" || name === "StrongEmphasis") {
        mark(from, to, name === "Emphasis" ? "italic" : "bold")
      } else if (name === "EmphasisMark") {
        replace(from, to)
      } else if (name === "InlineCode" || name === "FencedCode" || name === "CodeBlock") {
        mark(from, to, "code")
        return false
      } else if (name === "Link") {
        const url = node.getChild("URL")
        if (!url || url.from <= from + 3 || state.sliceDoc(url.from - 2, url.from) !== "](") return
        const title = state.sliceDoc(url.from, url.to)
        if (!/^https?:\/\//i.test(title)) return
        marks.push(Decoration.mark({ class: "note-link", attributes: { title } }).range(from + 1, url.from - 2))
        replace(from, from + 1)
        replace(url.from - 2, to)
      }
    },
  })
  return { decorations: Decoration.set([...marks, ...atoms], true), atoms: Decoration.set(atoms, true) }
}

export const noteMarkdown = StateField.define({
  create: renderMarkdown,
  update: (value, tr) => tr.docChanged || tr.reconfigured || syntaxTree(tr.state) !== syntaxTree(tr.startState)
    ? renderMarkdown(tr.state) : value,
  provide: field => [
    EditorView.decorations.from(field, value => value.decorations),
    EditorView.atomicRanges.of(view => view.state.field(field).atoms),
  ],
})
