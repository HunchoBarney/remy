import { Clock, Copy, Paperclip, Quote, X } from "lucide-react"
import { useState, type ReactNode } from "react"
import { flushSync } from "react-dom"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { useClient } from "@/state"
import { count, type FileInfo } from "@/work/files"
import type { Entry, Thread } from "@/work/model"
import { useRun, useStore, useWork } from "@/work/store"
import { focusAsk, useBoxBack, useBoxWords } from "../../ask"
import { quiet } from "./bits"
import { waiting } from "./goals"

/** What he sent for once the work before it is done, right above the box until its turn comes. `toIt` has a box that can write to others write to `thread`. */
export function Held({ thread, entries, place, toIt }: { thread: Thread; entries: Entry[] | undefined; place: string; toIt?: () => void }) {
  const { offline } = useWork()
  const run = useRun()
  const { source } = useStore()
  const { files: unsent } = useClient()
  const give = useBoxBack(place)
  const [busy, setBusy] = useState(false)
  const held = waiting(entries ?? [], thread.held)
  if (!held.length) return null
  /** Its files go from Remy, so they are read back to this Mac before that. */
  const back = async (id: string, files: FileInfo[] = [], text?: string) => {
    setBusy(true)
    const here: FileInfo[] = []
    try {
      if (text !== undefined) for (const file of files) here.push(await unsent.add(new File([await source.file!(file)], file.name, { type: file.type })))
      if (!await run({ type: "thread.unsay", thread: thread.id, run: id, ...(files.length && { files: files.map(({ id }) => id) }) })) return unsent.drop(here.map(({ id }) => id))
      if (text === undefined) return
      // The box for `thread` has to be there before the cursor goes in it.
      if (toIt) flushSync(toIt)
      give(text, here)
    } catch (error) {
      unsent.drop(here.map(({ id }) => id))
      toast.error((error as Error).message)
    } finally { setBusy(false) }
  }
  return (
    <ul data-box aria-label="Sent once this is done" className="mb-1.5 max-h-28 shrink-0 overflow-y-auto">
      {held.map(({ run: id, text, files, whole }) => (
        <li key={id} className="flex h-8 items-center gap-2 pl-4 text-small text-muted-foreground">
          <Clock aria-hidden className="size-3.5 shrink-0" /><span className="shrink-0">Next</span>
          <span className="min-w-0 flex-1 truncate text-foreground/85" title={text}>{text || files?.map(({ name }) => name).join(", ")}</span>
          {files && text && <span title={files.map(({ name }) => name).join(", ")} className="flex shrink-0 items-center gap-1"><Paperclip aria-hidden className="size-3" />{count(files)}</span>}
          {whole && <button className={quiet} disabled={offline || busy} onClick={() => void back(id, files, text)}>Edit</button>}
          <Button size="icon-xs" variant="ghost" aria-label="Don’t send" title="Don’t send" disabled={offline || busy} onClick={() => void back(id, files)}><X /></Button>
        </li>
      ))}
    </ul>
  )
}

/** Words with what he can do with them, shown where he points or goes with the keyboard. */
export function Kept({ entry, place, children }: { entry: Entry; place: string; children: ReactNode }) {
  const [, write] = useBoxWords(place)
  if ((entry.kind !== "say" && entry.kind !== "you") || !entry.text) return children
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
