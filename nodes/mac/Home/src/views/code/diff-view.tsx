import { memo, useLayoutEffect, useMemo, useRef, useState } from "react"
import { Button } from "@/components/ui/button"

export type DiffRow = { kind: "hunk" | "add" | "del" | "same" | "note"; text: string; before?: number; after?: number }
const ROW = 18
const CHUNK = 200
const WIDEST = 2_000

/** The lines of one file's unified diff. A part cut mid-file reads the same as the whole up to where it stops. */
export function diffRows(diff: string): DiffRow[] {
  const rows: DiffRow[] = []
  let before = 0, after = 0, inside = false
  for (const line of diff.split("\n")) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)/.exec(line)
    if (hunk) {
      before = Number(hunk[1])
      after = Number(hunk[2])
      inside = true
      rows.push({ kind: "hunk", text: hunk[3].trim() || `Line ${after}` })
    } else if (line.startsWith("diff --git ")) inside = false
    else if (!inside || !line) continue
    else if (line[0] === "+") rows.push({ kind: "add", text: line.slice(1), after: after++ })
    else if (line[0] === "-") rows.push({ kind: "del", text: line.slice(1), before: before++ })
    else if (line[0] === "\\") rows.push({ kind: "note", text: line.slice(2) })
    else rows.push({ kind: "same", text: line.slice(1), before: before++, after: after++ })
  }
  return rows
}

const signs = { add: "+", del: "−", same: " ", hunk: " ", note: " " }

const Chunk = memo(function Chunk({ rows, eager }: { rows: DiffRow[]; eager: boolean }) {
  const node = useRef<HTMLDivElement>(null)
  const [near, setNear] = useState(eager)
  useLayoutEffect(() => {
    if (eager || typeof IntersectionObserver === "undefined") return setNear(true)
    const observer = new IntersectionObserver(entries => setNear(entries.at(-1)!.isIntersecting), { rootMargin: "1200px 0px" })
    observer.observe(node.current!)
    return () => observer.disconnect()
  }, [eager])
  return (
    <div ref={node} data-diff-chunk style={{ height: rows.length * ROW }}>
      {near && rows.map((row, i) => (
        <div key={i} className={`diff-row diff-${row.kind}`}>
          <span className="diff-line" aria-hidden>{row.after ?? row.before}</span>
          <span className="diff-sign">{signs[row.kind]}</span>
          <span>{row.text.length > WIDEST ? `${row.text.slice(0, WIDEST)}…` : row.text}</span>
        </div>
      ))}
    </div>
  )
})

/** One file's diff. Only the lines near the screen are drawn, so a very large one scrolls like a small one. */
export function DiffView({ diff, more, loading }: { diff: string; more?: () => void; loading?: boolean }) {
  const { chunks, widest } = useMemo(() => {
    const rows = diffRows(diff)
    const chunks: DiffRow[][] = []
    for (let i = 0; i < rows.length; i += CHUNK) chunks.push(rows.slice(i, i + CHUNK))
    return { chunks, widest: rows.reduce((most, row) => Math.max(most, Math.min(row.text.length, WIDEST)), 0) }
  }, [diff])
  if (!chunks.length) return <p className="px-2 py-1 text-small text-muted-foreground">No text changes</p>
  return (
    <div>
      <div className="diff-scroll" tabIndex={0} role="group" aria-label="Changed lines">
        <div style={{ minWidth: `calc(${widest}ch + 72px)` }}>
          {chunks.map((rows, i) => <Chunk key={i} rows={rows} eager={i === 0} />)}
        </div>
      </div>
      {more && <Button size="sm" variant="ghost" className="mt-1" disabled={loading} onClick={more}>{loading ? "Loading…" : "Show more"}</Button>}
    </div>
  )
}
