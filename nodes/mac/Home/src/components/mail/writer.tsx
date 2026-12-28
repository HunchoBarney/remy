import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react"
import { ArrowUp, Forward, Paperclip, RotateCw, Trash2, Undo2, X } from "lucide-react"
import { RemyMark } from "@/components/remy-mark"
import { InlineError } from "@/components/inline-error"
import { Button } from "@/components/ui/button"
import { Kbd } from "@/components/ui/kbd"
import { Spinner } from "@/components/ui/spinner"
import { TextShimmer } from "@/components/ui/text-shimmer"
import type { Composer, ComposerFile } from "@/bridge/mail"
import type { MailThread } from "@/lib/mail"
import { GmailCheck, useGmailReview } from "@/components/gmail-check"
import { changesRecipients, newKey, ready } from "@/lib/mail-compose"
import { fileSize } from "@/lib/mail-words"
import { cn } from "@/lib/utils"
import { Act } from "./act"
import { fileIcon } from "./file-icon"
import { Recipients, type Settles } from "./recipients"
import { useDesk, useMail } from "./use-mail"

/** Remy's line under a reply: pressed as it is he drafts one, or he's told what it should say. */
function RemyLine({ composer }: { composer: Composer }) {
  const desk = useDesk()
  const { key, note = "" } = composer
  const ask = async () => { if ((await desk.draftReply(key, note)) !== false) desk.composer(key, { note: undefined }) }
  if (composer.drafting) return <div role="status" className="flex h-7 min-w-0 flex-1 items-center gap-2 basis-48 px-1.5"><RemyMark size={16} /><TextShimmer as="span" className="text-small">Drafting</TextShimmer></div>
  return (
    <div className="flex h-7 min-w-0 flex-1 items-center gap-2 basis-48 rounded-full bg-foreground/[0.05] pr-0.5 pl-2 focus-within:bg-foreground/[0.08]">
      <RemyMark size={16} blink={false} className="shrink-0" />
      <input aria-label="What Remy’s draft should say" placeholder="Draft with Remy" value={note} onChange={(e) => desk.composer(key, { note: e.target.value || undefined })} className="h-full min-w-0 flex-1 bg-transparent text-small outline-none placeholder:text-muted-foreground"
        onKeyDown={(e) => { if (e.key === "Enter" && !e.metaKey && !e.nativeEvent.isComposing) { e.preventDefault(); void ask() } }} />
      <Button size="icon-xs" variant="ghost" aria-label="Draft" className="rounded-full text-muted-foreground" onClick={() => void ask()}><ArrowUp /></Button>
    </div>
  )
}

function Attached({ composer, file }: { composer: Composer; file: ComposerFile }) {
  const desk = useDesk()
  const Icon = fileIcon(file)
  const done = file.size ? Math.min(1, (file.sent ?? 0) / file.size) : 0
  return (
    <li className="relative flex h-8 max-w-64 min-w-0 items-center gap-2 overflow-hidden rounded-lg bg-foreground/[0.05] pr-1 pl-2 text-small">
      {file.request && <span role="progressbar" aria-label={"Attaching " + file.name} aria-valuenow={Math.round(done * 100)} className="absolute inset-y-0 left-0 bg-blue/12 transition-[width]" style={{ width: done * 100 + "%" }} />}
      <span className="relative grid size-4 shrink-0 place-items-center text-muted-foreground">{file.request ? <Spinner className="size-3.5" /> : <Icon className="size-4" strokeWidth={1.5} />}</span>
      <span title={file.name} className="relative min-w-0 truncate">{file.name}</span>
      <span title={file.error} className={cn("relative shrink-0", file.error ? "text-coral" : "text-muted-foreground")}>{file.error ? "Not attached" : fileSize(file.size)}</span>
      {file.error && file.file && <Button size="icon-xs" variant="ghost" aria-label={"Try " + file.name + " again"} title="Try again" className="relative -mx-1 rounded-full text-muted-foreground" onClick={() => void desk.upload(file.id)}><RotateCw /></Button>}
      <Button size="icon-xs" variant="ghost" aria-label={"Remove " + file.name} className="relative -ml-1 rounded-full text-muted-foreground" onClick={() => desk.unattach(composer.key, file.id)}><X /></Button>
    </li>
  )
}

const carriesFiles = (data: DataTransfer) => data.types.includes("Files")

function useWriterLayout(composer: Composer, needsReview: boolean) {
  const { card } = composer
  const area = useRef<HTMLTextAreaElement>(null)
  const box = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = area.current
    if (!el) return
    const min = card ? 200 : 88
    el.style.height = needsReview ? min + "px" : "0"
    el.style.height = Math.max(min, el.scrollHeight) + "px"
  }, [composer.text, card, needsReview])

  const attaching = needsReview && !card && composer.files?.some((file) => file.request)
  useLayoutEffect(() => {
    if (attaching) box.current?.scrollIntoView({ block: "nearest" })
  }, [attaching])
  return { area, box }
}

export function Writer({ composer, thread, onClose }: { composer: Composer; thread?: MailThread; onClose: () => void }) {
  const desk = useDesk()
  const accounts = useMail((state) => state.accounts) ?? []
  const online = useMail((state) => state.online)
  const { key, card } = composer
  const [copies, setCopies] = useState(composer.cc.length > 0 || composer.bcc.length > 0 || !!composer.typing?.cc || !!composer.typing?.bcc)
  const picker = useRef<HTMLInputElement>(null)
  const to = useRef<Settles>(null)
  const cc = useRef<Settles>(null)
  const bcc = useRef<Settles>(null)
  const [over, setOver] = useState(false)
  const review = composer.other && composer.other.text === undefined
  const takes = composer.kind !== "forward" && !composer.kept
  const from = accounts.find((account) => account.key === composer.account)
  const paused = useMail((_, mail) => !mail.writable(composer.account))
  const reply = composer.thread !== undefined && composer.kind !== "new"
  const edit = (change: Partial<Composer>) => desk.composer(key, { ...change, touched: true })
  const recipients = (change: Partial<Pick<Composer, "to" | "cc" | "bcc">>) =>
    reply && !changesRecipients(composer, change) ? desk.composer(key, change) : edit(change)
  const half = (field: "to" | "cc" | "bcc") => ({ keepQuery: composer.kind === "reply" || composer.kind === "all", text: composer.typing?.[field], onText: (text?: string) => desk.composer(key, { typing: { ...composer.typing, [field]: text } }) })
  /** The conversation opened by itself, so the keys aren't his reply's yet. */
  const passing = !card && desk.snapshot().open?.auto === true
  const [replacement] = useState(newKey)
  const needsReview = reply && !composer.forward
  const seen = thread && thread.account === composer.account && thread.id === composer.thread ? thread.seen : undefined
  const needsSave = desk.writing.needsReview(composer, seen)
  const able = !needsSave && ready(composer) && online && !composer.other && !paused
  const compose = desk.forReview(composer, composer.pressed === "changed" ? replacement : key)
  const checking = needsReview && able && composer.saved !== "saving" && !Object.values(composer.typing ?? {}).some(Boolean)
  const reviewable = useMail((state) => state.reviewable)
  const check = useGmailReview(checking ? [compose] : [], JSON.stringify([online, key, reviewable]),
    (value) => desk.reviewReply(value), (ticket) => desk.cancelReply(ticket))

  const { area, box } = useWriterLayout(composer, needsReview)

  const focusComposer = useEffectEvent(() => {
    if (passing || desk.writing.typing(composer) || composer.to.length === 0 && composer.kind !== "reply" && composer.kind !== "all") return
    const el = area.current
    el?.focus({ preventScroll: true })
    el?.setSelectionRange(composer.text.length, composer.text.length)
    if (!card) box.current?.scrollIntoView({ block: "nearest" })
  })
  useEffect(() => { focusComposer() }, [key])

  const drafting = useRef(false)
  useEffect(() => {
    if (drafting.current && !composer.drafting && !card) box.current?.scrollIntoView({ block: "nearest", behavior: "smooth" })
    drafting.current = composer.drafting === true
  }, [composer.drafting, card, box])

  const kept = check.reviews?.[0]?.files ?? composer.kept
  const send = () => {
    if (needsSave || ![to, cc, bcc].every((line) => line.current?.settle() ?? true)) return
    const now = desk.snapshot().composers[key]
    if (!now || !online || !ready(now)) return
    if (!needsReview) return desk.submit(key)
    const review = checking && check.take()?.[0]
    if (review) desk.submit(key, { compose, ticket: review.ticket })
  }
  return (
    <div ref={box} role="group" aria-label={card ? undefined : "Reply"} data-clear data-mail-writer={key}
      onKeyDown={(e) => {
        if (e.key === "Enter" && e.metaKey && !e.nativeEvent.isComposing) { e.preventDefault(); e.stopPropagation(); send() }
        else if (e.key === "Escape" && !card && !e.defaultPrevented) { e.preventDefault(); e.stopPropagation(); onClose() }
      }}
      onPaste={(e) => {
        const files = [...e.clipboardData.files]
        if (!takes || !files.length || e.clipboardData.types.includes("text/plain")) return
        e.preventDefault()
        desk.attach(key, files)
      }}
      onDragOver={(e) => { if (takes && carriesFiles(e.dataTransfer)) { e.preventDefault(); e.dataTransfer.dropEffect = "copy"; setOver(true) } }}
      onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false) }}
      onDrop={(e) => { if (!takes || !carriesFiles(e.dataTransfer)) return; e.preventDefault(); setOver(false); desk.attach(key, [...e.dataTransfer.files]) }}
      className={cn("flex flex-col", needsReview && "[--review-room:10rem] @max-[470px]:[--review-room:14rem] @max-[300px]:[--review-room:17rem]", over && (card ? "rounded-xl shadow-[0_0_0_2px_var(--ring)]" : "ring-2 ring-ring"), !card && "rounded-2xl border bg-background/80 px-4 pt-2 pb-3 shadow-[0_1px_2px_rgb(0_0_0/0.04),0_8px_24px_-16px_rgb(0_0_0/0.18)] dark:bg-card/80")}>
      <Recipients ref={to} label="To" value={composer.to} onChange={(to) => recipients({ to })} {...half("to")} autoFocus={!composer.to.length && !passing}>
        {!copies && <button type="button" className="h-6 shrink-0 rounded px-1 text-small text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60" onClick={() => setCopies(true)}>Cc Bcc</button>}
        {!card && <Button size="icon-xs" variant="ghost" aria-label="Close reply" className="-mr-1.5 rounded-full text-muted-foreground" onClick={onClose}><X /></Button>}
      </Recipients>
      {copies && <Recipients ref={cc} label="Cc" value={composer.cc} onChange={(cc) => recipients({ cc })} {...half("cc")} />}
      {copies && <Recipients ref={bcc} label="Bcc" value={composer.bcc} onChange={(bcc) => recipients({ bcc })} {...half("bcc")} />}
      {!reply && (
        <>
          {(paused || accounts.length > 1) && (
            <div className="flex h-8 items-center gap-2">
              <label htmlFor={key + "-from"} className="w-9 shrink-0 text-small text-muted-foreground">From</label>
              {paused || composer.forward || composer.thread || composer.kept ? <span className="truncate">{desk.address(composer.account) ?? "Mailbox unavailable"}</span> : (
                <select id={key + "-from"} value={composer.account} onChange={(e) => desk.from(key, e.target.value)} className="h-6 min-w-0 rounded bg-transparent text-body outline-none focus-visible:ring-2 focus-visible:ring-ring/60">
                  {accounts.filter((account) => !account.error).map((account) => <option key={account.key} value={account.key}>{account.address}</option>)}
                </select>
              )}
            </div>
          )}
          <input aria-label="Subject" placeholder="Subject" value={composer.subject} onChange={(e) => edit({ subject: e.target.value })} className="h-9 border-b border-border/60 bg-transparent font-medium outline-none placeholder:font-normal placeholder:text-muted-foreground" />
        </>
      )}
      <textarea ref={area} id={key + "-message"} aria-label="Message" dir="auto" value={composer.text} onChange={(e) => edit({ text: e.target.value })} className="mt-2 w-full resize-none overflow-hidden bg-transparent text-lead leading-[1.5] tracking-normal outline-none" />
      {!needsReview && from?.signature && <p className="mt-1 text-body whitespace-pre-wrap text-faint">{from.signature}</p>}
      {composer.forward && <p className="mt-3 flex items-center gap-2 text-small text-muted-foreground"><Forward className="size-3.5 shrink-0" /><span className="truncate">{composer.subject.replace(/^\s*fwd?\s*:\s*/i, "")}</span></p>}
      {kept && kept.length > 0 && <ul aria-label="Files" className="mt-3 flex flex-wrap gap-1.5">{kept.map((file) => { const Icon = fileIcon(file); return <li key={file.id} title={file.name} className="flex h-8 max-w-64 min-w-0 items-center gap-2 rounded-lg bg-foreground/[0.05] px-2 text-small"><Icon className="size-4 shrink-0 text-muted-foreground" strokeWidth={1.5} /><span className="truncate">{file.name}</span><span className="shrink-0 text-muted-foreground">{fileSize(file.size)}</span></li> })}</ul>}
      {composer.files && composer.files.length > 0 && <ul aria-label="Files" className="mt-3 flex flex-wrap gap-1.5">{composer.files.map((file) => <Attached key={file.id} composer={composer} file={file} />)}</ul>}
      {composer.other && (
        <div role="status" className="mt-3 flex flex-wrap items-center gap-2 rounded-card bg-muted/60 px-3 py-2 text-small">
          <div className="min-w-0 flex-1 basis-48">
            <p className="text-muted-foreground">{review ? composer.draft ? "Check the draft in Gmail before sending." : "Keep your words as a separate reply? Check Gmail first." : "You have another reply here"}</p>
            {composer.other.text !== undefined && <p dir="auto" className="mt-0.5 max-h-32 overflow-y-auto whitespace-pre-wrap break-words">{composer.other.text}</p>}
          </div>
          <Button disabled={paused} size="xs" variant="ghost" className="rounded-full" onClick={() => review ? desk.writing.separate(key) : desk.writing.settle(key, true)}>{review ? "Keep separate" : "Keep this one"}</Button>
          {(!review || composer.draft) && <Button disabled={paused} size="xs" variant="pill" className="rounded-full px-2.5" onClick={() => review ? void desk.useGmailDraft(key) : desk.writing.settle(key, false)}>{review ? "Use Gmail draft" : "Use the other one"}</Button>}
        </div>
      )}
      {needsSave && !composer.other && (
        <div role="status" className="mt-3 flex flex-wrap items-center gap-2 rounded-card bg-muted/60 px-3 py-2 text-small">
          <p className="min-w-0 flex-1 basis-48 text-muted-foreground">{seen?.length ? "Check the conversation above before saving." : "Reopen the conversation to check it before saving."}</p>
          {thread && !!seen?.length && <Button disabled={paused || !!composer.pressed} size="xs" variant="pill" className="rounded-full px-2.5" onClick={() => desk.writing.review(key, thread)}>Save changes</Button>}
        </div>
      )}
      <InlineError message={composer.trouble} onDismiss={() => desk.composer(key, { trouble: undefined })} />
      {needsReview && (
        <div className="h-(--review-room) py-2">
          {checking
            ? <GmailCheck inline review={check.reviews?.[0]} error={check.error} refresh={check.refresh} />
            : <label htmlFor={key + "-message"} className="block h-full cursor-text" aria-hidden="true" />}
        </div>
      )}
      <div className={cn("mt-3 flex items-center gap-2", needsReview && "flex-wrap")}>
        <Button variant="primary" size="sm" className="rounded-full pr-1.5 pl-3.5" disabled={!able || (needsReview && (!checking || !check.ready))} onClick={send}>Send <Kbd className="h-4.5 bg-background/20 text-inherit">⌘↩</Kbd></Button>
        {reply ? <RemyLine composer={composer} /> : <span className="flex-1" />}
        {composer.before !== undefined && <Button size="xs" variant="ghost" className="rounded-full" onClick={() => edit({ text: composer.before, before: undefined })}><Undo2 /> Mine</Button>}
        <div className={needsReview ? "ml-auto flex items-center gap-2" : "contents"}>
          <span role="status" className={cn("shrink-0 text-small text-muted-foreground", needsReview && "min-w-24 text-right", composer.saved === "failed" && "text-coral")}>{!online ? "Offline" : paused ? "Saving paused" : composer.saved === "failed" ? "Not saved" : composer.touched || composer.saved === undefined ? "" : composer.saved === "saving" ? "Saving" : "Draft saved"}</span>
          {takes && (
            <>
              <input ref={picker} type="file" multiple hidden onChange={(e) => { desk.attach(key, [...e.target.files ?? []]); e.target.value = "" }} />
              <Act label="Attach" onClick={() => picker.current?.click()}><Paperclip /></Act>
            </>
          )}
          <Act label="Discard" disabled={paused} onClick={() => { desk.discard(key); if (card) onClose() }}><Trash2 /></Act>
        </div>
      </div>
    </div>
  )
}
