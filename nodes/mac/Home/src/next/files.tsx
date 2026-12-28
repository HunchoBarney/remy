import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react"
import { Paperclip, X } from "lucide-react"
import { toast } from "sonner"
import { fileIcon } from "@/components/mail/file-icon"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { Skeleton } from "@/components/ui/skeleton"
import { cn } from "@/lib/utils"
import { useClient } from "@/state"
import { count, isPicture, MAX_FILES, sized, type FileInfo } from "@/work/files"
import type { Entry } from "@/work/model"
import { useRun, useStore, useWork } from "@/work/store"

/** The longest text that shows here. */
const MAX_SHOWN = 1024 * 1024
const opens = ({ type, text, size }: FileInfo) => isPicture(type) || Boolean(text && size <= MAX_SHOWN)

/** What is in one, read once it is `wanted`, with why when it can't be. `read` stays the same for as long as the file does. */
function useBlob(read: () => Promise<Blob | undefined>, wanted = true) {
  const [got, set] = useState<{ blob?: Blob; why?: string }>({})
  useEffect(() => {
    if (!wanted) return
    let gone = false
    read().then((blob) => { if (!gone) set(blob ? { blob } : { why: "It isn’t on this Mac any more." }) }, (error: Error) => { if (!gone) set({ why: error.message }) })
    return () => { gone = true }
  }, [read, wanted])
  return got
}
/** An address the page can show a picture by, for as long as it does. */
function useAddress(blob?: Blob) {
  const [url, setUrl] = useState<string>()
  useEffect(() => {
    if (!blob) return
    const made = URL.createObjectURL(blob)
    setUrl(made)
    return () => { URL.revokeObjectURL(made); setUrl(undefined) }
  }, [blob])
  return url
}

const Chip = ({ file, className }: { file: FileInfo; className?: string }) => {
  const Icon = fileIcon({ name: file.name, mime: file.type })
  return (
    <span className={cn("flex h-12 w-52 max-w-full items-center gap-2.5 rounded-[12px] border bg-card px-3 text-left", className)}>
      <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" strokeWidth={1.5} />
      <span className="min-w-0"><span className="block truncate text-small font-medium">{file.name}</span><span className="block text-small text-muted-foreground tabular">{sized(file.size)}</span></span>
    </span>
  )
}

function Unsent({ file, remove }: { file: FileInfo; remove: () => void }) {
  const { files } = useClient()
  const read = useCallback(() => files.read(file.id), [files, file.id])
  const url = useAddress(useBlob(read, isPicture(file.type)).blob)
  return (
    <li title={file.name} className="group/file relative">
      {isPicture(file.type) ? <span className="block size-12 overflow-hidden rounded-[12px] border bg-muted">{url && <img src={url} alt={file.name} className="size-full object-cover" />}</span> : <Chip file={file} className="pr-7" />}
      <Button type="button" size="icon-xs" variant="outline" aria-label={"Remove " + file.name} onClick={remove} className="absolute -top-1.5 -right-1.5 size-5 rounded-full bg-popover opacity-0 transition-opacity group-hover/file:opacity-100 focus-visible:opacity-100"><X className="size-3!" /></Button>
    </li>
  )
}

const carries = (data: DataTransfer) => data.types.includes("Files")

/** Pictures and files in a box: he pastes, drops or picks them, and nothing of them leaves this Mac before he sends. `change` is told what to do to those the box has. */
export function useFiles({ files, on, change }: { files: readonly FileInfo[]; /** Whether he can add any here. */ on: boolean; change: (next: (now: FileInfo[]) => FileInfo[]) => void }) {
  const client = useClient()
  const picker = useRef<HTMLInputElement>(null)
  const [over, setOver] = useState(false)
  const [adding, setAdding] = useState(0)
  const add = async (given: File[]) => {
    const room = Math.max(0, MAX_FILES - files.length - adding), taken = given.slice(0, room)
    if (given.length > room) toast.error(`One message takes up to ${MAX_FILES} files.`)
    if (!taken.length) return
    setAdding((n) => n + taken.length)
    for (const file of taken) {
      try { const made = await client.files.add(file); change((now) => [...now, made]) } catch (error) { toast.error((error as Error).message) }
      setAdding((n) => n - 1)
    }
  }
  return {
    adding: adding > 0,
    /** Goes on the box, so all of it takes a drop. */
    drop: on ? {
      onDragOver: (e: React.DragEvent) => { if (!carries(e.dataTransfer)) return; e.preventDefault(); e.dataTransfer.dropEffect = "copy"; setOver(true) },
      onDragLeave: (e: React.DragEvent) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false) },
      onDrop: (e: React.DragEvent) => { if (!carries(e.dataTransfer)) return; e.preventDefault(); setOver(false); void add([...e.dataTransfer.files]) },
    } : {},
    /** Words copied together with a picture of them, as from a spreadsheet, are pasted as words. */
    paste: (e: React.ClipboardEvent) => {
      const given = [...e.clipboardData.files]
      if (!on || !given.length || e.clipboardData.types.includes("text/plain")) return
      e.preventDefault()
      void add(given)
    },
    over: on && over,
    button: on && <>
      <input ref={picker} hidden type="file" multiple onChange={(e) => { const given = [...e.target.files ?? []]; e.target.value = ""; void add(given) }} />
      <Button type="button" size="icon-sm" variant="ghost" aria-label="Add pictures or files" title="Add pictures or files" onClick={() => picker.current?.click()} className="shrink-0 rounded-full text-muted-foreground"><Paperclip /></Button>
    </>,
    list: files.length > 0 && (
      <ul aria-label="Files" className="flex max-h-32 flex-wrap gap-2 overflow-y-auto px-3 pt-3 pb-0.5">
        {files.map((file) => <Unsent key={file.id} file={file} remove={() => { change((now) => now.filter(({ id }) => id !== file.id)); client.files.drop([file.id]) }} />)}
      </ul>
    ),
  }
}

/** How far the files of a message on its way are. One that goes at once needs no word of it. */
export function Going({ files }: { files: readonly FileInfo[] }) {
  const { files: unsent } = useClient()
  const [slow, setSlow] = useState(false)
  useEffect(() => { const timer = setTimeout(() => setSlow(true), 500); return () => clearTimeout(timer) }, [])
  const gone = () => files.reduce((sum, { id }) => sum + unsent.went(id), 0)
  const all = files.reduce((sum, { size }) => sum + size, 0), went = useSyncExternalStore(unsent.subscribe, gone, gone)
  if (!slow) return null
  return <p role="status" className="flex items-baseline gap-1 px-4 pb-1.5 text-small text-muted-foreground"><span className="min-w-0 truncate">Sending {files.length === 1 ? files[0].name : count(files)}</span><span className="shrink-0 tabular">· {Math.min(100, Math.floor((100 * went) / all))}%</span></p>
}

/** True from when it is about to come into view, so a long conversation reads only the pictures he looks at. */
function useNear() {
  const [near, setNear] = useState(typeof IntersectionObserver === "undefined")
  const ref = useCallback((el: Element | null) => {
    if (!el || near) return
    const watch = new IntersectionObserver((all) => { if (all.some((one) => one.isIntersecting)) setNear(true) }, { rootMargin: "200px" })
    watch.observe(el)
    return () => watch.disconnect()
  }, [near])
  return [near, ref] as const
}

function useRead({ id, type }: FileInfo) {
  const { source } = useStore()
  return useCallback(() => source.file?.({ id, type }) ?? Promise.resolve(undefined), [source, id, type])
}

function Sent({ file, open }: { file: FileInfo; open: () => void }) {
  const [near, ref] = useNear()
  const picture = isPicture(file.type)
  const { blob, why } = useBlob(useRead(file), near && picture), url = useAddress(blob)
  return (
    <li ref={ref} className="min-w-0">
      <button title={file.name} aria-label={"Open " + file.name} onClick={open} className="block max-w-full rounded-[12px] outline-none focus-visible:ring-2 focus-visible:ring-ring/60">
        {!picture || why ? <Chip file={file} className="transition-colors hover:bg-muted/60" /> : <span className="block size-28 overflow-hidden rounded-[12px] border bg-muted">{url && <img src={url} alt={file.name} className="size-full object-cover" />}</span>}
      </button>
    </li>
  )
}

/** One he sent, at full size, and where he removes it. */
function Viewer({ file, close }: { file: FileInfo; close: () => void }) {
  const { offline } = useWork()
  const run = useRun()
  const [sure, setSure] = useState(false)
  const [busy, setBusy] = useState(false)
  const { blob, why } = useBlob(useRead(file), opens(file)), picture = isPicture(file.type)
  const url = useAddress(picture ? blob : undefined)
  const [text, setText] = useState<string>()
  useEffect(() => { if (blob && !picture) void blob.text().then(setText) }, [blob, picture])
  const remove = async () => { setBusy(true); if (await run({ type: "file.delete", file: file.id })) return close(); setBusy(false) }
  let body: ReactNode
  if (!opens(file)) body = <p className="text-body text-muted-foreground">{file.text ? "It’s too long to show here." : "This kind of file can’t be shown here."} The agent has all of it.</p>
  else if (why) body = <p role="alert" className="text-body text-muted-foreground">{why}</p>
  else if (picture) body = url ? <img src={url} alt={file.name} className="mx-auto max-h-[65vh] max-w-full rounded-lg object-contain" /> : <Skeleton className="h-64" />
  else body = text === undefined ? <Skeleton className="h-64" /> : <pre tabIndex={0} className="max-h-[65vh] overflow-auto rounded-lg bg-foreground/[0.045] p-3 font-mono text-small whitespace-pre-wrap outline-none wrap-anywhere">{text}</pre>
  return (
    <Dialog open onOpenChange={(open) => { if (!open) close() }}>
      <DialogContent className={cn("max-h-[90vh] gap-3 overflow-y-auto", opens(file) && "sm:max-w-3xl")}>
        <div className="min-w-0 pr-8"><DialogTitle className="truncate leading-snug" title={file.name}>{file.name}</DialogTitle><DialogDescription className="text-small tabular">{sized(file.size)}</DialogDescription></div>
        {body}
        <div className="flex min-h-7 flex-wrap items-center gap-2 text-small text-muted-foreground">
          {sure ? <><span className="min-w-0 grow basis-52 text-pretty">Remove from Remy and ask your computers to remove their copies? What the agent did with it stays.</span><span className="ml-auto flex gap-2"><Button autoFocus size="sm" variant="ghost" className="rounded-full" onClick={() => setSure(false)}>Cancel</Button><Button size="sm" variant="destructive" className="rounded-full" disabled={busy || offline} onClick={() => void remove()}>Remove</Button></span></>
            : <Button size="sm" variant="ghost" className="-ml-2 rounded-full text-muted-foreground" disabled={offline} onClick={() => setSure(true)}>Remove file</Button>}
        </div>
      </DialogContent>
    </Dialog>
  )
}

/** What he sent with a message, above its words. */
export function SentFiles({ entry: { files = [], removed, removing, text, unsent }, readOnly }: { entry: Extract<Entry, { kind: "you" }>; readOnly?: boolean }) {
  const [open, setOpen] = useState<FileInfo>()
  // Files he took back went back to his box, and words that weren't sent say so themselves.
  const note = unsent ? !text && files.length > 0 && "Not sent" : removed && (removed === 1 ? "You removed a file from Remy" : `You removed ${removed} files from Remy`)
  if (!files.length && !note) return null
  return (
    <div className="mb-1.5 ml-auto flex w-fit max-w-[88%] flex-col items-end gap-1">
      {[true, false].map((pictures) => [pictures, files.filter(({ type }) => isPicture(type) === pictures)] as const).map(([pictures, some]) => some.length > 0 && (
        <ul key={String(pictures)} aria-label={pictures ? "Pictures" : "Files"} className="flex max-w-full flex-wrap justify-end gap-1.5">
          {some.map((file) => readOnly
            ? <li key={file.id} title={file.name} className="min-w-0 max-w-full"><Chip file={file} /></li>
            : <Sent key={file.id} file={file} open={() => setOpen(file)} />)}
        </ul>
      ))}
      {note && <p className="max-w-sm text-right text-small text-muted-foreground text-pretty">{note}{!unsent && removing && ". A computer hasn’t confirmed removal. Remy asks again when it reconnects."}</p>}
      {!readOnly && open && <Viewer file={open} close={() => setOpen(undefined)} />}
    </div>
  )
}
