import { useState } from "react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import type { FeedItem } from "@/bridge/types"
import { cn } from "@/lib/utils"
import { useClient, useRemyState } from "@/state"
import { InlineError } from "./inline-error"

/** Every drafted reply in one place, to change, leave out, or send together. */
export default function Drafts({ items, onClose }: { items: FeedItem[]; onClose: () => void }) {
  const client = useClient()
  const { errors, writing, replyEdits } = useRemyState()
  const [skip, setSkip] = useState<Record<string, boolean>>({})
  const drafting = writing["bulk-draft"]
  const sending = writing["bulk-send"]
  const chosen = items.filter((i) => !skip[i.id] && !i.maybe_sent)
  const draftText = (i: FeedItem) => replyEdits[i.id] ?? i.draft ?? ""
  const ready = chosen.every((i) => draftText(i).trim())
  const send = async () => {
    const result = await client.sendReplies(chosen.map((i) => ({ item: i.id, text: draftText(i).trim() })), "bulk-send")
    if (result && chosen.every((i) => result.sent?.includes(i.id))) onClose()
  }
  return (
    <Dialog open onOpenChange={(open) => { if (!open && !sending) onClose() }}>
      <DialogContent aria-describedby={undefined} className="max-h-[80vh] overflow-y-auto sm:max-w-[520px]">
        <DialogHeader>
          <DialogTitle>Review drafts</DialogTitle>
        </DialogHeader>
        <ul className="space-y-3">
          {items.map((i) => {
            const mayHaveSent = i.maybe_sent
            return (
            <li key={i.id} className={cn("rounded-xl border p-3 transition-opacity duration-150", skip[i.id] && "opacity-50")}>
              <div className="flex items-center gap-2 text-[12px]">
                <span className="min-w-0 flex-1 truncate"><span className="font-medium">{i.from?.name ?? i.app}</span> <span className="text-muted-foreground">· {i.title}</span></span>
                <label className="flex shrink-0 items-center gap-1.5 text-muted-foreground"><Switch size="sm" disabled={sending || mayHaveSent} checked={!skip[i.id] && !mayHaveSent} onCheckedChange={(on) => setSkip({ ...skip, [i.id]: !on })} aria-label={`Send the reply to ${i.from?.name ?? i.app}`} /> Send</label>
              </div>
              {drafting && replyEdits[i.id] === undefined && !i.draft ? <Skeleton className="mt-2 h-16 rounded-md" /> : <Textarea value={draftText(i)} disabled={skip[i.id] || sending || mayHaveSent} onChange={(e) => client.setReplyDraft(i.id, e.target.value)} className="mt-2 min-h-16 text-[13px]" aria-label={`Reply to ${i.from?.name ?? i.app}`} placeholder="Write a reply" />}
              {mayHaveSent && <p className="mt-2 text-small text-muted-foreground">Check the app before sending again.</p>}
            </li>
            )
          })}
        </ul>
        <InlineError message={errors["bulk-send"] ?? errors["bulk-draft"]} />
        <DialogFooter>
          <Button variant="ghost" className="rounded-full" disabled={sending} onClick={onClose}>Cancel</Button>
          <Button className="rounded-full active:scale-[0.97]" disabled={!chosen.length || !ready || sending || drafting} onClick={send}>{sending ? "Sending…" : `Send ${chosen.length} ${chosen.length === 1 ? "reply" : "replies"}`}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
