import { Fragment, type ReactNode } from "react"
import { isNative } from "@/bridge/native"

const inline = /\*\*([^*\n]+)\*\*|`([^`\n]+)`|!?\[([^\]\n]+)\]\(((?:https:\/\/|mailto:)(?:[^\s()]|\([^\s()]*\))+)\)|(https:\/\/(?:[^\s<>"'()\]]|\([^\s<>"'()]*\))*(?:[^\s<>"'()\].,;:!?]|\([^\s<>"'()]*\)))/g
/** The Mac app hands any link to his browser, so its own page never leaves Remy. */
export const away = (url: string) => ({ href: url, target: isNative() ? undefined : "_blank", rel: "noopener noreferrer", referrerPolicy: "no-referrer" } as const)
export function WebLink({ url, children }: { url: string; children: ReactNode }) {
  return <a {...away(url)} title={url} className="rounded underline decoration-foreground/30 underline-offset-2 outline-none hover:decoration-current focus-visible:ring-2 focus-visible:ring-ring/50">{children}</a>
}
function words(text: string): ReactNode[] {
  const out: ReactNode[] = []
  let at = 0
  for (const m of text.matchAll(inline)) {
    if (m.index > at) out.push(text.slice(at, m.index))
    out.push(<Fragment key={m.index}>{m[1] ? <strong className="font-semibold">{m[1]}</strong> : m[2] ? <code className="rounded bg-muted px-1 py-px font-mono text-[0.9em]">{m[2]}</code> : <WebLink url={m[4] ?? m[5]}>{m[3] ?? m[5].replace(/^https:\/\/(www\.)?/, "")}</WebLink>}</Fragment>)
    at = m.index + m[0].length
  }
  return at ? [...out, text.slice(at)] : [text]
}

type Block = { kind: "p" | "h" | "ul" | "ol" | "code"; lines: string[]; start?: number }
function blocks(text: string): Block[] {
  const out: Block[] = []
  let open: Block | undefined
  for (const line of text.split("\n")) {
    if (open?.kind === "code") { if (/^\s*```/.test(line)) open = undefined; else open.lines.push(line); continue }
    if (/^\s*```/.test(line)) { out.push(open = { kind: "code", lines: [] }); continue }
    if (!line.trim()) { open = undefined; continue }
    const item = /^\s*(?:[-*•]|(\d{1,3})[.)])\s+(.+)$/.exec(line)
    const head = /^#{1,4}\s+(.+)$/.exec(line)
    if (head) { out.push({ kind: "h", lines: [head[1]] }); open = undefined; continue }
    const kind = item ? (item[1] ? "ol" : "ul") : "p"
    if (open?.kind !== kind) out.push(open = { kind, lines: [], ...(item?.[1] && { start: Number(item[1]) }) })
    open.lines.push(item ? item[2] : line)
  }
  return out
}

/** What Remy or a bot wrote, with the few marks they use. Anything else stays the text it is. An email's or a page's words can end up here, so nothing in it loads by itself: an image is only a link. */
export function Prose({ text }: { text: string }) {
  return (
    <div className="space-y-2 text-[13.5px] leading-[20px] text-pretty wrap-anywhere select-text">
      {blocks(text).map(({ kind, lines, start }, i) => kind === "code" ? <pre key={i} className="overflow-x-auto rounded-lg bg-muted/70 px-3 py-2 font-mono text-[12px] leading-[18px]">{lines.join("\n")}</pre>
        : kind === "h" ? <p key={i} className="font-semibold">{words(lines[0])}</p>
        : kind === "p" ? <p key={i} className="whitespace-pre-wrap">{words(lines.join("\n"))}</p>
        : kind === "ul" ? <ul key={i} className="list-disc space-y-0.5 pl-4 marker:text-faint">{lines.map((l, n) => <li key={n}>{words(l)}</li>)}</ul>
        : <ol key={i} start={start} className="list-decimal space-y-0.5 pl-5 marker:text-muted-foreground">{lines.map((l, n) => <li key={n}>{words(l)}</li>)}</ol>)}
    </div>
  )
}
