import { Clock, Copy, Quote, X } from "lucide-react"
import type { ReactNode } from "react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import type { Entry, Thread } from "@/work/model"
import { useRun, useWork } from "@/work/store"
import { focusAsk, useBoxWords } from "../../ask"
import { quiet } from "./bits"
import { waiting } from "./goals"

/** What he sent for once the work before it is done, right above the box until its turn comes. */
export function Held({ thread, entries, place }: { thread: Thread; entries: Entry[] | undefined; place: string }) {
  const { offline } = useWork()
  const run = useRun()
  const [, write] = useBoxWords(place)
  const held = waiting(entries ?? [], thread.held)
  if (!held.length) return null
  const back = async (id: string, text?: string) => {
    if (!await run({ type: "thread.unsay", thread: thread.id, run: id }) || !text) return
    write((now) => [text, now].filter(Boolean).join("\n"))
    focusAsk(place)
  }
  return (
    <ul aria-label="Sent once this is done" className="mb-1.5 max-h-28 shrink-0 overflow-y-auto">
      {held.map(({ run: id, text, whole }) => (
        <li key={id} className="flex h-8 items-center gap-2 pl-4 text-small text-muted-foreground">
          <Clock aria-hidden className="size-3.5 shrink-0" /><span className="shrink-0">Next</span>
          <span className="min-w-0 flex-1 truncate text-foreground/85" title={text}>{text}</span>
          {whole && <button className={quiet} disabled={offline} onClick={() => void back(id, text)}>Edit</button>}
          <Button size="icon-xs" variant="ghost" aria-label="Don’t send" title="Don’t send" disabled={offline} onClick={() => void back(id)}><X /></Button>
        </li>
      ))}
    </ul>
  )
}

/** Words with what he can do with them, shown where he points or goes with the keyboard. */
export function Kept({ entry, place, children }: { entry: Entry; place: string; children: ReactNode }) {
  const [, write] = useBoxWords(place)
  if (entry.kind !== "say" && entry.kind !== "you") return children
  const { text } = entry
  const quote = () => {
    write((now) => (now ? now.trimEnd() + "\n\n" : "") + text.trim().split("\n").map((line) => "> " + line).join("\n") + "\n\n")
    focusAsk(place)
  }
  return (
    <div className="group/words relative">
      {children}
      <div className="pointer-events-none absolute right-0 bottom-0 flex translate-y-1/2 rounded-full border bg-card opacity-0 transition-opacity group-focus-within/words:pointer-events-auto group-focus-within/words:opacity-100 group-hover/words:pointer-events-auto group-hover/words:opacity-100">
        <Button size="icon-xs" variant="ghost" aria-label="Copy" title="Copy" className="rounded-full" onClick={() => void navigator.clipboard?.writeText(text).then(() => toast("Copied"), () => toast.error("Couldn’t copy that"))}><Copy /></Button>
        <Button size="icon-xs" variant="ghost" aria-label="Quote" title="Quote in your message" className="rounded-full" onClick={quote}><Quote /></Button>
      </div>
    </div>
  )
}
