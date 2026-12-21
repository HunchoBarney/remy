import { useLayoutEffect, useMemo, useRef, useState } from "react"
import { EditorState } from "@codemirror/state"
import { EditorView } from "@codemirror/view"
import { unifiedMergeView } from "@codemirror/merge"
import { parsePatch, type StructuredPatchHunk } from "diff"
import { Button } from "@/components/ui/button"

const theme = EditorView.theme({
  "&": { background: "transparent", color: "var(--foreground)" },
  ".cm-scroller": { fontFamily: "var(--font-mono)", fontSize: "12px", lineHeight: "18px" },
  ".cm-gutters": { background: "transparent", border: "none" },
  ".cm-deletedChunk": { background: "var(--event-red-bg)", textDecoration: "none" },
  ".cm-changedLine": { background: "var(--event-green-bg)" },
  "&.cm-merge-b .cm-changedText": { background: "none" },
})

function Hunk({ hunk }: { hunk: StructuredPatchHunk }) {
  const parent = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const content = (sign: string) => hunk.lines.map((line, index) => {
      if (!line.startsWith(" ") && !line.startsWith(sign)) return ""
      return line.slice(1) + (hunk.lines[index + 1]?.startsWith("\\") ? "" : "\n")
    }).join("")
    const view = new EditorView({
      parent: parent.current!,
      doc: content("+"),
      extensions: [
        EditorState.readOnly.of(true), EditorView.editable.of(false), EditorView.lineWrapping, theme,
        unifiedMergeView({ original: content("-"), mergeControls: false, syntaxHighlightDeletions: false }),
      ],
    })
    return () => view.destroy()
  }, [hunk])
  return (
    <div className="my-2">
      <span className="font-mono text-meta text-muted-foreground">@@ -{hunk.oldStart},{hunk.oldLines} +{hunk.newStart},{hunk.newLines} @@</span>
      <div ref={parent} />
    </div>
  )
}

export default function Changes({ patch }: { patch: string }) {
  const [raw, setRaw] = useState(false)
  const files = useMemo(() => {
    if (patch.length > 200_000) return
    try {
      const parsed = parsePatch(patch)
      if (!parsed.length || parsed.some(f => !f.oldFileName || !f.newFileName) ||
        parsed.reduce((sum, file) => sum + file.hunks.length, 0) > 40) return
      return parsed
    } catch { return }
  }, [patch])
  return (
    <div>
      {files && <div className="mb-3 flex items-center justify-between text-small text-muted-foreground">
        {files.length} {files.length === 1 ? "file" : "files"}
        <Button variant="ghost" size="sm" onClick={() => setRaw(!raw)}>{raw ? "Unified" : "Raw patch"}</Button>
      </div>}
      {raw || !files ? <pre className="text-small wrap-anywhere whitespace-pre-wrap">{patch}</pre> :
        files.map((file, index) => {
          const oldName = file.oldFileName!.replace(/^a\//, "")
          const newName = file.newFileName!.replace(/^b\//, "")
          const label = file.isDelete || newName === "/dev/null" ? `${oldName} · Deleted` :
            file.isCreate || oldName === "/dev/null" ? `${newName} · Added` :
            oldName !== newName ? `${oldName} → ${newName}` : newName
          const lines = file.hunks.flatMap(hunk => hunk.lines)
          return (
            <details open key={index} className="mb-5">
              <summary className="text-small font-medium wrap-anywhere">
                {label} {file.isBinary ? "· Binary" : <>
                  <span className="ml-1 text-event-green">+{lines.filter(line => line.startsWith("+")).length}</span>
                  <span className="ml-1 text-event-red">−{lines.filter(line => line.startsWith("-")).length}</span>
                </>}
              </summary>
              {file.hunks.map((hunk, i) => <Hunk hunk={hunk} key={i} />)}
            </details>
          )
        })}
    </div>
  )
}
