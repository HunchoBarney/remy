import { useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from "react"
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands"
import { markdown } from "@codemirror/lang-markdown"
import { Compartment, EditorState } from "@codemirror/state"
import { EditorView, keymap } from "@codemirror/view"
import { TaskList } from "@lezer/markdown"
import { Bold, Heading2, Italic, Link2, List, Paperclip, SquareCheck, X } from "lucide-react"
import { Toolbar } from "radix-ui"
import type { Note } from "@/bridge/notes"
import { Button } from "@/components/ui/button"
import { attachImage, imageTypes, limitBody, noteMarkdown, overLimit, selectedText } from "./note-editor-markdown"
import "./note-editor.css"

type Props = Pick<Note, "body"> & {
  onChange: (body: string) => void
  onSelection: (selection: string) => void
  readOnly: boolean
  /** Puts him at the start of the text. */
  ref?: Ref<{ start: () => void }>
}

function emphasis(view: EditorView, delimiter: string) {
  if (view.state.readOnly) return false
  const { from, to } = view.state.selection.main
  const n = delimiter.length
  const before = view.state.sliceDoc(Math.max(0, from - 3), from).match(/\*+$/)?.[0] ?? ""
  const after = view.state.sliceDoc(to, to + 3).match(/^\*+/)?.[0] ?? ""
  const width = Math.min(before.length, after.length)
  const unwrap = n === 1 ? width % 2 === 1 : width >= 2
  const offset = unwrap ? -n : n
  view.dispatch({
    changes: unwrap
      ? [{ from: from - n, to: from }, { from: to, to: to + n }]
      : [{ from, insert: delimiter }, { from: to, insert: delimiter }],
    selection: { anchor: from + offset, head: to + offset },
  })
  view.focus()
  return true
}

function block(view: EditorView, prefix: string) {
  const { doc, selection } = view.state
  const { from, to } = selection.main
  const first = doc.lineAt(from).number
  const last = doc.lineAt(Math.max(from, to - 1)).number
  const changes = []
  for (let i = first; i <= last; i++) {
    const line = doc.line(i)
    const marker = /^(?:#{1,6} |[-+*] (?:\[[ xX]\] )?)/.exec(line.text)?.[0] ?? ""
    const remove = marker.replace(/\[[xX]\]/, "[ ]") === prefix
    changes.push({ from: line.from, to: line.from + marker.length, insert: remove ? "" : prefix })
  }
  const edits = view.state.changes(changes)
  view.dispatch({ changes: edits, selection: { anchor: edits.mapPos(from, 1), head: edits.mapPos(to, 1) } })
  view.focus()
}

const formats = [
  ["Heading", Heading2, (view: EditorView) => block(view, "## ")],
  ["Bold", Bold, (view: EditorView) => emphasis(view, "**")],
  ["Italic", Italic, (view: EditorView) => emphasis(view, "*")],
  ["Bulleted list", List, (view: EditorView) => block(view, "- ")],
  ["Checklist", SquareCheck, (view: EditorView) => block(view, "- [ ] ")],
] as const

const mode = new Compartment()
const access = (readOnly: boolean) => [
  EditorState.readOnly.of(readOnly),
  EditorView.editable.of(!readOnly),
  EditorView.contentAttributes.of({ "aria-label": "Note text", "aria-readonly": String(readOnly), tabindex: "0" }),
]

export function NoteEditor({ body, onChange, onSelection, readOnly, ref }: Props) {
  const host = useRef<HTMLDivElement>(null)
  const editor = useRef<EditorView | null>(null)
  const file = useRef<HTMLInputElement>(null)
  const [link, setLink] = useState(false)
  const [error, setError] = useState("")
  const callbacks = useRef({ onChange, onSelection })
  useLayoutEffect(() => { callbacks.current = { onChange, onSelection } })

  useImperativeHandle(ref, () => ({
    start() {
      editor.current?.dispatch({ selection: { anchor: 0 }, scrollIntoView: true })
      editor.current?.focus()
    },
  }), [])

  function attach(image: File) {
    const view = editor.current
    if (!view || view.state.readOnly) return
    setError("")
    void attachImage(view, image).catch(reason => {
      if (view === editor.current) setError(reason.message)
    })
  }

  useLayoutEffect(() => {
    const view = new EditorView({
      parent: host.current!,
      doc: body,
      extensions: [
        mode.of(access(readOnly)),
        limitBody,
        EditorView.lineWrapping,
        EditorView.domEventHandlers({
          paste(event) {
            const image = event.clipboardData?.files[0]
            if (!image) return false
            attach(image)
            return true
          },
          drop(event) {
            const image = event.dataTransfer?.files[0]
            if (!image) return !event.dataTransfer?.getData("text/plain")
            attach(image)
            return true
          },
        }),
        markdown({ extensions: TaskList, completeHTMLTags: false, pasteURLAsLink: false }),
        noteMarkdown,
        history(),
        keymap.of([
          { key: "Mod-b", run: view => emphasis(view, "**") },
          { key: "Mod-i", run: view => emphasis(view, "*") },
          ...defaultKeymap, ...historyKeymap,
        ]),
        EditorView.updateListener.of(({ state, docChanged, selectionSet, transactions }) => {
          if (transactions.some(tr => tr.effects.some(effect => effect.is(overLimit)))) {
            setError("This note would exceed 4 MB. Choose a smaller image or shorten the text.")
          }
          if (docChanged) {
            setError("")
            callbacks.current.onChange(state.doc.toString())
          }
          if (selectionSet || docChanged) callbacks.current.onSelection(selectedText(state))
        }),
      ],
    })
    editor.current = view
    return () => { editor.current = null; view.destroy() }
  }, [])

  useLayoutEffect(() => {
    const view = editor.current!
    if (view.state.readOnly !== readOnly) {
      view.dispatch({ effects: mode.reconfigure(access(readOnly)) })
      setLink(false)
    }
  }, [readOnly])

  function closeLink() {
    setLink(false)
    editor.current?.focus()
  }

  return <div className="note-editor min-w-0">
    {!readOnly && <>
      <Toolbar.Root aria-label="Formatting" className="-ml-[6px] mb-2 flex flex-wrap items-center gap-[3px] text-muted-foreground">
        {formats.map(([label, Icon, apply]) =>
          <Toolbar.Button key={label} asChild onMouseDown={event => event.preventDefault()} onClick={() => apply(editor.current!)}>
            <Button type="button" variant="ghost" size="icon" title={label} aria-label={label}><Icon /></Button>
          </Toolbar.Button>)}
        <Toolbar.Separator className="mx-1 h-4 w-px bg-input" />
        <Toolbar.Button asChild onMouseDown={event => event.preventDefault()} onClick={() => setLink(!link)}>
          <Button type="button" variant="ghost" size="icon" title="Add link" aria-label="Add link" aria-expanded={link}><Link2 /></Button>
        </Toolbar.Button>
        <Toolbar.Button asChild onMouseDown={event => event.preventDefault()} onClick={() => file.current?.click()}>
          <Button type="button" variant="ghost" size="icon" title="Attach image" aria-label="Attach image"><Paperclip /></Button>
        </Toolbar.Button>
      </Toolbar.Root>
      <input hidden type="file" ref={file} accept={imageTypes} onChange={event => {
        const image = event.target.files?.[0]
        if (image) attach(image)
        event.target.value = ""
      }} />
      {link && <form className="mb-2 flex items-center gap-2" onSubmit={event => {
        event.preventDefault()
        const view = editor.current!
        const url = event.currentTarget.querySelector("input")!.value.replaceAll("(", "%28").replaceAll(")", "%29")
        if (!/^https?:\/\/\S+$/i.test(url)) return
        const { from, to } = view.state.selection.main
        const label = (view.state.sliceDoc(from, to) || url).replace(/([\\[\]])/g, "\\$1")
        const insert = `[${label}](${url})`
        view.dispatch({
          changes: { from, to, insert },
          selection: from === to ? { anchor: from + insert.length } : { anchor: from + 1, head: from + 1 + label.length },
        })
        closeLink()
      }}>
        <Link2 className="size-4 text-muted-foreground" />
        <input type="url" autoFocus required pattern="https?://.+" placeholder="https://" aria-label="Note link"
          className="min-w-0 flex-1 rounded-control px-2 py-1 focus-visible:outline-ring"
          onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); closeLink() } }} />
        <Button size="sm" type="submit" variant="ghost">Done</Button>
        <Button size="icon" type="button" variant="ghost" aria-label="Cancel" onClick={closeLink}><X /></Button>
      </form>}
      {error && <p role="alert" className="mb-2 text-small text-destructive">{error}</p>}
    </>}
    <div ref={host} />
  </div>
}
