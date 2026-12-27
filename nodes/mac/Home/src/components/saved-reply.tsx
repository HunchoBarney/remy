import { Button } from "@/components/ui/button"
import type { FeedItem } from "@/bridge/types"
import { hasMail } from "@/lib/contact-mail"
import { openMail } from "@/lib/mail"
import { replyOf } from "@/lib/reply"
import { useClient, useRemyState } from "@/state"

/** Under a reply box: the reply he saved in Mail when the box doesn't hold it, and which of the two to go on with. */
export function SavedReply({ item, disabled, onLeave }: { item: FeedItem; disabled?: boolean; onLeave: () => void }) {
  const client = useClient()
  const state = useRemyState()
  const { behind, base, other } = replyOf(item, state)
  const thread = item.saved_reply?.thread ?? item.conversation
  const text = behind ? other : item.draft
  const choice = state.replyBases[item.id]?.other
  const waiting = behind && !text && choice?.version !== undefined && choice.version !== item.saved_reply?.version
  const gmail = !text && !waiting && item.saved_reply?.gmail
  if (!thread || (!behind && (!item.saved_reply || item.draft || base.key))) return null
  const account = item.connection_key
  const inMail = hasMail(state) && account !== undefined
  const open = () => {
    if (inMail) openMail({ account, thread })
    else client.send({ type: "open", target: item.url ?? item.app })
    onLeave()
  }
  return (
    <div role="status" className="mt-2 flex flex-wrap items-center gap-2 rounded-card bg-muted/60 px-3 py-2 text-small">
      <div className="min-w-0 flex-1 basis-48">
        <p className="text-muted-foreground">{text ? "You saved another reply in Mail after this" : `${behind ? "You have another reply" : "Your unsent reply is"} in ${inMail ? "Mail" : "Gmail"}`}</p>
        {text || gmail
          ? <p dir="auto" className="mt-0.5 max-h-28 overflow-y-auto whitespace-pre-wrap [overflow-wrap:anywhere]">{text || gmail}</p>
          : behind && !waiting && <p>Review it there before replacing it.</p>}
      </div>
      {behind && (text || gmail) && <Button size="xs" variant="ghost" className="rounded-full" disabled={disabled || waiting} onClick={() => client.settleReply(item, true)}>Keep this one</Button>}
      {text
        ? <Button size="xs" variant="pill" className="rounded-full px-2.5" disabled={disabled} onClick={() => client.settleReply(item, false)}>Use Mail’s</Button>
        : <Button size="xs" variant="pill" className="rounded-full px-2.5" onClick={open}>{inMail ? "Open in Mail" : "Open in Gmail"}</Button>}
    </div>
  )
}
