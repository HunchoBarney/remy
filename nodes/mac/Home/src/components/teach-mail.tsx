import { ThumbsDown, ThumbsUp } from "lucide-react"
import { toast } from "sonner"
import type { FeedItem } from "@/bridge/types"
import type { RemyClient } from "@/bridge/client"
import { Button } from "@/components/ui/button"
import { useClient, useRemyState } from "@/state"

/** An email he can say something about: whether it needs him. */
export const teachable = (item: FeedItem) => item.kind === "reply" && (item.app === "gmail" || item.app === "outlook")

/** Tells Remy whether this email needs him, says what that changes, and offers to take it back. */
export async function teachMail(client: RemyClient, item: FeedItem, needs: boolean) {
  const target = `feed-${item.id}`
  const result = await client.write({ type: "feed.act", item: item.id, action: "teach", needs }, target, "feed")
  if (!result) return
  const undo = { label: "Undo", onClick: () => void client.write({ type: "feed.act", item: item.id, action: "teach", needs: null }, target, "feed") }
  const name = result.taught?.name, id = `teach-${item.id}`
  if (!name) toast(needs ? "Added to Needs you" : "Moved out of Needs you", { id, action: undo })
  else toast(needs ? `New mail from ${name} goes to Needs you now` : `Mail from ${name} stays out of Needs you now`, {
    id, description: needs ? "Change this in Settings, Apps." : "Unless it seems to ask you something. Change this in Settings, Apps.", action: undo })
}

/** One tap on a mail row that says Remy put it in the wrong place. */
export function TeachMail({ item, needs }: { item: FeedItem; needs: boolean }) {
  const client = useClient()
  const { features, stale, writing } = useRemyState()
  if (!features.includes("mail.teach") || !teachable(item)) return null
  const label = needs ? "This needs me" : "Doesn't need me"
  return (
    <Button size="icon-xs" variant="ghost" aria-label={label} title={label} aria-disabled={stale.feed !== undefined || undefined} disabled={writing[`feed-${item.id}`]} onClick={() => void teachMail(client, item, needs)} className="rounded-full text-muted-foreground">
      {needs ? <ThumbsUp /> : <ThumbsDown />}
    </Button>
  )
}
