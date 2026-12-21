import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { ArrowUp, Forward, Trash2, Undo2, X } from "lucide-react"
import { RemyMark } from "@/components/remy-mark"
import { InlineError } from "@/components/inline-error"
import { Button } from "@/components/ui/button"
import { Kbd } from "@/components/ui/kbd"
import { TextShimmer } from "@/components/ui/text-shimmer"
import type { Composer } from "@/bridge/mail"
import { composeOf, ready, written } from "@/lib/mail-compose"
import { cn } from "@/lib/utils"
import { Act } from "./act"
import { Recipients } from "./recipients"
import { useDesk, useMail } from "./use-mail"

const AUTOSAVE = 1_500

/** Remy's line under a reply: pressed as it is he drafts one, or he's told what it should say. */
function RemyLine({ composer }: { composer: Composer }) {
  const desk = useDesk()
  const [note, setNote] = useState("")
  const ask = () => { void desk.draftReply(composer.key, note); setNote("") }
  if (composer.drafting) return <div role="status" className="flex h-7 min-w-0 flex-1 items-center gap-2 px-1.5"><RemyMark size={16} /><TextShimmer as="span" className="text-small">Drafting</TextShimmer></div>
  return (
    <div className="flex h-7 min-w-0 flex-1 items-center gap-2 rounded-full bg-foreground/[0.05] pr-0.5 pl-2 focus-within:bg-foreground/[0.08]">
      <RemyMark size={16} blink={false} className="shrink-0" />
      <input aria-label="What Remy’s draft should say" placeholder="Draft with Remy" value={note} onChange={(e) => setNote(e.target.value)} className="h-full min-w-0 flex-1 bg-transparent text-small outline-none placeholder:text-muted-foreground"
        onKeyDown={(e) => { if (e.key === "Enter" && !e.metaKey && !e.nativeEvent.isComposing) { e.preventDefault(); ask() } }} />
      <Button size="icon-xs" variant="ghost" aria-label="Draft" className="rounded-full text-muted-foreground" onClick={ask}><ArrowUp /></Button>
    </div>
  )
}

export function Writer({ composer, onClose }: { composer: Composer; onClose: () => void }) {
  const desk = useDesk()
  const accounts = useMail((state) => state.accounts) ?? []
  const online = useMail((state) => state.online)
  const { key, card } = composer
  const [copies, setCopies] = useState(composer.cc.length > 0 || composer.bcc.length > 0)
  const area = useRef<HTMLTextAreaElement>(null)
  const box = useRef<HTMLDivElement>(null)
  const from = accounts.find((account) => account.key === composer.account)
  const reply = composer.thread !== undefined && composer.kind !== "new"
  const edit = (change: Partial<Composer>) => desk.composer(key, { ...change, touched: true })
  const able = ready(composer) && online

  useLayoutEffect(() => {
    const el = area.current
    if (!el) return
    const { overflow } = el.style
    el.style.height = "0"
    el.style.height = Math.max(card ? 200 : 88, el.scrollHeight) + "px"
    el.style.overflow = overflow
  }, [composer.text, card])

  useEffect(() => {
    if (composer.to.length === 0 && composer.kind !== "reply" && composer.kind !== "all") return
    const el = area.current
    el?.focus({ preventScroll: true })
    el?.setSelectionRange(composer.text.length, composer.text.length)
    if (!card) box.current?.scrollIntoView({ block: "nearest" })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])

  const drafting = useRef(false)
  useEffect(() => {
    if (drafting.current && !composer.drafting && !card) box.current?.scrollIntoView({ block: "nearest", behavior: "smooth" })
    drafting.current = composer.drafting === true
  }, [composer.drafting, card])

  useEffect(() => {
    if (!composer.touched || !online || composer.drafting || !written(composer)) return
    const timer = setTimeout(() => {
      desk.composer(key, { touched: false })
      void desk.saveDraft(composeOf(composer))
    }, AUTOSAVE)
    return () => clearTimeout(timer)
  }, [composer, online, desk, key])

  /** Going to another conversation keeps the words here and in Gmail's drafts. */
  useEffect(() => () => {
    const now = desk.snapshot().composers[key]
    if (!now?.touched || now.shut || !written(now) || !desk.snapshot().online) return
    desk.composer(key, { touched: false })
    void desk.saveDraft(composeOf(now))
  }, [desk, key])

  const send = () => { if (able) desk.submit(key) }
  const pickMailbox = (account: string) => {
    if (composer.draft) void desk.discardDraft(composer.account, composer.draft)
    edit({ account, draft: undefined })
  }
  return (
    <div ref={box} role="group" aria-label={card ? undefined : "Reply"} data-mail-writer={key}
      onKeyDown={(e) => {
        if (e.key === "Enter" && e.metaKey && !e.nativeEvent.isComposing) { e.preventDefault(); e.stopPropagation(); send() }
        else if (e.key === "Escape" && !card && !e.defaultPrevented) { e.preventDefault(); e.stopPropagation(); onClose() }
      }}
      className={cn("flex flex-col", !card && "rounded-2xl border bg-background/80 px-4 pt-2 pb-3 shadow-[0_1px_2px_rgb(0_0_0/0.04),0_8px_24px_-16px_rgb(0_0_0/0.18)] dark:bg-card/80")}>
      <Recipients label="To" value={composer.to} onChange={(to) => edit({ to })} autoFocus={!composer.to.length}>
        {!copies && <button type="button" className="h-6 shrink-0 rounded px-1 text-small text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60" onClick={() => setCopies(true)}>Cc Bcc</button>}
        {!card && <Button size="icon-xs" variant="ghost" aria-label="Close reply" className="-mr-1.5 rounded-full text-muted-foreground" onClick={onClose}><X /></Button>}
      </Recipients>
      {copies && <Recipients label="Cc" value={composer.cc} onChange={(cc) => edit({ cc })} />}
      {copies && <Recipients label="Bcc" value={composer.bcc} onChange={(bcc) => edit({ bcc })} />}
      {!reply && (
        <>
          {accounts.length > 1 && (
            <div className="flex h-8 items-center gap-2">
              <label htmlFor={key + "-from"} className="w-8 shrink-0 text-small text-muted-foreground">From</label>
              {composer.forward || composer.thread ? <span className="truncate">{from?.address}</span> : (
                <select id={key + "-from"} value={composer.account} onChange={(e) => pickMailbox(e.target.value)} className="-ml-1 h-6 min-w-0 rounded bg-transparent text-body outline-none focus-visible:ring-2 focus-visible:ring-ring/60">
                  {accounts.filter((account) => !account.error).map((account) => <option key={account.key} value={account.key}>{account.address}</option>)}
                </select>
              )}
            </div>
          )}
          <input aria-label="Subject" placeholder="Subject" value={composer.subject} onChange={(e) => edit({ subject: e.target.value })} className="h-9 border-b border-border/60 bg-transparent font-medium outline-none placeholder:font-normal placeholder:text-muted-foreground" />
        </>
      )}
      <textarea ref={area} aria-label="Message" dir="auto" value={composer.text} onChange={(e) => edit({ text: e.target.value })} className="mt-2 w-full resize-none overflow-hidden bg-transparent text-[14px] leading-[1.55] outline-none" />
      {from?.signature && <p className="mt-1 text-[13px] leading-[1.5] whitespace-pre-wrap text-faint">{from.signature}</p>}
      {composer.forward && <p className="mt-3 flex items-center gap-2 text-small text-muted-foreground"><Forward className="size-3.5 shrink-0" /><span className="truncate">{composer.subject.replace(/^\s*fwd?\s*:\s*/i, "")}</span></p>}
      <InlineError message={composer.trouble} onDismiss={() => desk.composer(key, { trouble: undefined })} />
      <div className="mt-3 flex items-center gap-2">
        <Button size="sm" className="rounded-full pr-1.5 pl-3.5" disabled={!able} onClick={send}>Send <Kbd className="h-4.5 bg-background/20 text-inherit">⌘↩</Kbd></Button>
        {reply ? <RemyLine composer={composer} /> : <span className="flex-1" />}
        {composer.before !== undefined && <Button size="xs" variant="ghost" className="rounded-full" onClick={() => edit({ text: composer.before, before: undefined })}><Undo2 /> Mine</Button>}
        <span role="status" className={cn("shrink-0 text-meta text-muted-foreground", composer.saved === "failed" && "text-coral")}>{!online ? "Offline" : composer.saved === "failed" ? "Not saved" : composer.touched || composer.saved === undefined ? "" : composer.saved === "saving" ? "Saving" : "Draft saved"}</span>
        <Act label="Discard" onClick={() => { desk.discard(key); if (card) onClose() }}><Trash2 /></Act>
      </div>
    </div>
  )
}
