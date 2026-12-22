import { useEffect, useState } from "react"
import { ChevronDown, CornerUpLeft, Ellipsis, Forward, ReplyAll } from "lucide-react"
import { toast } from "sonner"
import { InlineError } from "@/components/inline-error"
import { PersonAvatar } from "@/components/person"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { clock } from "@/lib/clock"
import type { MailAddress, MailFile, MailMessage, MailThread } from "@/lib/mail"
import { dayAndTime, exactly, fileKind, fileSize, nameOf, when } from "@/lib/mail-words"
import { cn } from "@/lib/utils"
import { useRemyState } from "@/state"
import { fileIcon } from "./file-icon"
import { MessageBody } from "./message-body"
import { openFile } from "./open-link"
import { useDesk } from "./use-mail"

function Files({ message, account }: { message: MailMessage; account: string }) {
  const desk = useDesk()
  const [opening, setOpening] = useState<string>()
  const open = async (file: MailFile) => {
    setOpening(file.id)
    try { await openFile(desk, await desk.file(account, message.id, file)) }
    catch (error) { toast.error(`Couldn’t open ${file.name}`, { description: (error as Error).message }) }
    setOpening(undefined)
  }
  return (
    <ul aria-label="Files" className="mt-4 flex flex-wrap gap-2">
      {message.files.map((file) => {
        const Icon = fileIcon(file)
        return (
          <li key={file.id} className="min-w-0">
            <button type="button" disabled={opening === file.id} onClick={() => void open(file)} title={file.name} className="flex max-w-64 items-center gap-2.5 rounded-xl border bg-background/60 py-1.5 pr-3.5 pl-2.5 text-left outline-none hover:bg-foreground/[0.04] focus-visible:ring-2 focus-visible:ring-ring/50">
              <span className="grid size-7 shrink-0 place-items-center text-muted-foreground">{opening === file.id ? <Spinner /> : <Icon className="size-5" strokeWidth={1.5} />}</span>
              <span className="min-w-0"><span className="block truncate leading-4 font-medium">{file.name}</span><span className="block text-meta text-muted-foreground">{[fileKind(file.name, file.mime), fileSize(file.size)].filter(Boolean).join(" · ")}</span></span>
            </button>
          </li>
        )
      })}
    </ul>
  )
}

const short = (person: MailAddress & { you?: true }, mine: string[]) => mine.includes(person.email.toLowerCase()) ? "me" : nameOf(person).split(/\s+/)[0]

function Details({ message }: { message: MailMessage }) {
  const lines: [string, MailAddress[]][] = [["From", [message.from]], ["To", message.to], ["Cc", message.cc], ["Bcc", message.bcc ?? []], ["Reply to", message.reply_to ?? []]]
  return (
    <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-small select-text">
      {lines.filter(([, people]) => people.length).map(([label, people]) => (
        <div key={label} className="contents"><dt className="text-muted-foreground">{label}</dt><dd className="wrap-anywhere">{people.map((person, i) => <span key={person.email + i}>{i > 0 && ", "}{person.name && person.name !== person.email && person.name + " "}<span className="text-muted-foreground">{person.email}</span></span>)}</dd></div>
      ))}
      <dt className="text-muted-foreground">Date</dt><dd>{exactly(message.at)}</dd>
    </dl>
  )
}

export function Message({ thread, message, open, onToggle, mine, many }: { thread: MailThread; message: MailMessage; open: boolean; onToggle?: () => void; mine: string[]; many: boolean }) {
  const desk = useDesk()
  const [details, setDetails] = useState(false)
  const [error, setError] = useState<string>()
  const [tries, setTries] = useState(0)
  const now = clock()
  const name = message.from.you ? "Me" : nameOf(message.from)
  const missing = open && message.more === true
  const { connection } = useRemyState()
  const offline = connection === "offline"
  useEffect(() => {
    if (!missing || connection === "offline") return
    let live = true
    setError(undefined)
    desk.body(thread.account, message.id).catch((reason: Error) => { if (live) setError(reason.message) })
    return () => { live = false }
  }, [missing, tries, desk, thread.account, message.id, connection])

  if (!open) return (
    <button type="button" aria-expanded={false} onClick={onToggle} className="flex w-full items-center gap-3 rounded-xl px-3 py-2 text-left outline-none hover:bg-foreground/[0.04] focus-visible:ring-2 focus-visible:ring-ring/50">
      <PersonAvatar person={{ name: nameOf(message.from) }} className="size-7" />
      <span className="shrink-0 font-medium">{name}</span>
      <span dir="auto" className="min-w-0 flex-1 truncate text-muted-foreground">{message.snippet}</span>
      <span className="shrink-0 text-meta text-muted-foreground tabular">{when(message.at, now)}</span>
    </button>
  )
  const to = [...message.to, ...message.cc].map((person) => short(person, mine))
  const recipients = to.length > 3 ? to.slice(0, 2).join(", ") + " +" + (to.length - 2) : to.join(", ")
  return (
    <article aria-label={`${name}, ${exactly(message.at)}`} className="px-3 py-3">
      <header className="flex items-start gap-3">
        <PersonAvatar person={{ name: nameOf(message.from) }} className="size-9" />
        <div className="min-w-0 flex-1" onClick={(e) => { if (onToggle && e.target === e.currentTarget) onToggle() }}>
          <p className="flex min-w-0 items-baseline gap-2"><span dir="auto" className="truncate font-semibold">{name}</span>{!message.from.you && message.from.name && <span className="min-w-0 shrink-[4] truncate text-small text-muted-foreground">{message.from.email}</span>}</p>
          <button type="button" aria-expanded={details} onClick={() => setDetails(!details)} className="flex max-w-full items-center gap-0.5 rounded text-small text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60"><span className="truncate">{recipients ? "to " + recipients : "Details"}</span><ChevronDown className={cn("size-3 shrink-0 transition-transform duration-150", details && "rotate-180")} /></button>
        </div>
        <button type="button" disabled={!many} onClick={onToggle} title={exactly(message.at)} className="shrink-0 rounded pt-0.5 text-small text-muted-foreground tabular outline-none focus-visible:ring-2 focus-visible:ring-ring/60">{dayAndTime(message.at, now)}</button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild><Button size="icon-xs" variant="ghost" aria-label="More" className="-mt-0.5 -mr-1 rounded-full text-muted-foreground"><Ellipsis /></Button></DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-40" onCloseAutoFocus={(e) => e.preventDefault()}>
            <DropdownMenuItem onSelect={() => desk.answer(thread, "reply", message)}><CornerUpLeft /> Reply</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => desk.answer(thread, "all", message)}><ReplyAll /> Reply all</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => desk.forward(thread, message)}><Forward /> Forward</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </header>
      {details && <Details message={message} />}
      <div className="mt-3">
        {missing && offline ? <><p dir="auto" className="text-body wrap-anywhere select-text">{message.snippet}</p><p role="status" className="mt-4 text-small text-muted-foreground">Offline. The rest of this message needs a connection.</p></>
          : missing ? error ? <InlineError message={error} onRetry={() => setTries(tries + 1)} /> : <div role="status" aria-label="Loading message" className="space-y-2"><Skeleton className="h-3 w-4/5" /><Skeleton className="h-3 w-3/5" /></div>
          : <MessageBody message={message} account={thread.account} />}
        {message.clipped && <p className="mt-2 text-small text-muted-foreground">The rest is too long to show</p>}
      </div>
      {message.files.length > 0 && <Files message={message} account={thread.account} />}
    </article>
  )
}
