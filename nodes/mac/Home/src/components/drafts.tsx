import { useState } from "react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import type { FeedItem } from "@/bridge/types"
import { remysWords, replyOf } from "@/lib/reply"
import { useKnown } from "@/lib/known"
import { cn } from "@/lib/utils"
import { useClient, useRemyState } from "@/state"
import { dialogFields, tallDialog } from "./event-edit"
import { InlineError } from "./inline-error"
import { NewerMail } from "./newer-mail"
import { GmailCheck, useGmailReview } from "./gmail-check"
import { SavedReply } from "./saved-reply"

/** Every drafted reply in one place, to change, leave out, or send together. */
export function Drafts({ items, onClose }: { items: FeedItem[]; onClose: () => void }) {
  const client = useClient()
  const state = useRemyState()
  const { errors, writing, replyEdits } = state
  const known = useKnown()
  const [skip, setSkip] = useState<Record<string, boolean>>({})
  /** Home may have asked for some of these itself just before, and those come with its own answer. */
  const drafting = writing["bulk-draft"] || writing["auto-drafts"]
  const [held, setHeld] = useState<{ id: string; text: string }>()
  const sending = writing["bulk-send"]
  const chosen = items.filter((i) => !skip[i.id] && !i.maybe_sent)
  const reply = (i: FeedItem) => replyOf(i, state, held?.id === i.id ? held.text : undefined)
  const ready = chosen.every((i) => reply(i).text.trim() && !reply(i).behind)
  const replies = chosen.map((i) => ({ item: i.id, text: reply(i).text.trim(), ...reply(i).base }))
  const gmail = replies.filter((r, at) => chosen[at]?.app === "gmail" && r.text).map((r) => ({ ...r, seen: state.newerMail[r.item]?.seen ?? [] }))
  const check = useGmailReview(gmail, JSON.stringify([state.homeGeneration, state.connection, state.features.includes("gmail.review.v1")]),
    (value) => client.reviewReply(value), (ticket) => client.send({ type: "feed.review.cancel", ticket }))
  const send = async () => {
    const result = await client.sendReplies(replies, "bulk-send", check.take())
    if (result && chosen.every((i) => result.sent?.includes(i.id))) onClose()
  }
  return (
    <Dialog open onOpenChange={(open) => { if (!open && !sending) onClose() }}>
      <DialogContent aria-describedby={undefined} className={cn(tallDialog, "sm:max-w-[520px]")}>
        <DialogHeader>
          <DialogTitle>Review drafts</DialogTitle>
        </DialogHeader>
        <ul className={cn(dialogFields, "gap-3")}>
          {items.map((i) => {
            const mayHaveSent = i.maybe_sent
            const name = known(i.from)?.name ?? i.app
            return (
            <li key={i.id} className={cn("rounded-xl border p-3 transition-opacity", skip[i.id] && "opacity-50")}>
              <div className="flex items-center gap-2 text-[12px]">
                <span className="min-w-0 flex-1 truncate"><span className="font-medium">{name}</span> <span className="text-muted-foreground">· {i.title}</span></span>
                <label className="flex shrink-0 items-center gap-1.5 text-muted-foreground"><Switch size="sm" disabled={sending || mayHaveSent} checked={!skip[i.id] && !mayHaveSent} onCheckedChange={(on) => setSkip({ ...skip, [i.id]: !on })} aria-label={`Send the reply to ${name}`} /> Send</label>
              </div>
              {gmail.some((r) => r.item === i.id) ? <GmailCheck review={check.reviews?.[gmail.findIndex((r) => r.item === i.id)]} error={check.error} refresh={check.refresh} /> : <NewerMail item={i.id} />}
              {(drafting || writing[`draft-${i.id}`]) && held?.id !== i.id && replyEdits[i.id] === undefined && !i.draft && !i.saved_reply ? <Skeleton className="mt-2 h-16 rounded-md" /> : <Textarea value={reply(i).text} disabled={skip[i.id] || sending || mayHaveSent} onChange={(e) => client.setReplyDraft(i.id, e.target.value)} onFocus={() => setHeld((was) => was?.id === i.id ? was : { id: i.id, text: remysWords(i, state) })} onBlur={(e) => { if (!held?.text && document.activeElement !== e.target) setHeld(undefined) }} className="mt-2 min-h-16 text-[13px]" aria-label={`Reply to ${name}`} placeholder="Write a reply" />}
              {!mayHaveSent && !skip[i.id] && <SavedReply item={i} disabled={sending} onLeave={onClose} />}
              {mayHaveSent && <p className="mt-2 text-small text-muted-foreground">Check the app before sending again.</p>}
            </li>
            )
          })}
        </ul>
        <InlineError message={errors["bulk-send"] ?? errors["bulk-draft"]} />
        <DialogFooter>
          <Button variant="ghost" className="rounded-full" disabled={sending} onClick={onClose}>Cancel</Button>
          <Button variant="primary" className="rounded-full" disabled={!chosen.length || !ready || !check.ready || sending} onClick={send}>{sending ? "Sending…" : `Send ${chosen.length} ${chosen.length === 1 ? "reply" : "replies"}`}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
