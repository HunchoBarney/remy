import { useState } from "react"
import { Bot, ChevronRight, CircleAlert, Undo2 } from "lucide-react"
import { toast } from "sonner"
import type { Did, DidItem } from "@/bridge/types"
import { Button } from "@/components/ui/button"
import { openDetail, type Detail } from "@/lib/detail"
import { clock } from "@/lib/format"
import { cn } from "@/lib/utils"
import { useClient, useRemyState } from "@/state"
import { AppIcon } from "./app-icon"
import { AppLogo } from "./app-logo"

const tile = "size-6 rounded-md"

function DidIcon({ did }: { did: Did }) {
  if (did.agent !== "remy" && !did.app) return <span className={cn("grid shrink-0 place-items-center bg-muted text-muted-foreground", tile)}><Bot className="size-3.5" strokeWidth={1.75} /></span>
  if (!did.app || did.app === "remy") return <AppIcon app="Remy" />
  return /^[a-z]/.test(did.app) ? <AppLogo src={`https://logos.composio.dev/api/${did.app}`} name={did.app} className={tile} /> : <AppIcon app={did.app} />
}

/** Opens what a row is about: in Remy when it's still here, otherwise where it lives. */
function useOpenItem(item?: DidItem) {
  const client = useClient()
  const { feed, calendar, tasks } = useRemyState()
  const here: Detail = !item?.id ? null
    : feed.some(({ id }) => id === item.id) ? { kind: "feed", id: item.id }
    : calendar?.events.some(({ id }) => id === item.id) ? { kind: "event", id: item.id }
    : tasks?.tasks.some(({ id }) => id === item.id) ? { kind: "task", id: item.id } : null
  if (here) return () => openDetail(here)
  const url = item?.url
  return url?.startsWith("https://") ? () => { client.send({ type: "open", target: url }) } : undefined
}

/** One thing Remy or a bot did. The reason and the item are there when he opens it. `tight` keeps no room for an Undo it doesn't have. */
export function DidRow({ did, tight }: { did: Did; tight?: boolean }) {
  const client = useClient()
  const { errors, writing } = useRemyState()
  const [open, setOpen] = useState(false)
  const openItem = useOpenItem(did.undone ? undefined : did.item)
  const target = `undo-${did.id}`
  const more = Boolean(did.why || openItem)
  const undo = async () => { if (await client.undoDid(did)) toast("Undone", { description: did.text }) }
  return (
    <div className="group rounded-lg transition-colors duration-150 hover:bg-muted/60">
      <div className="flex min-h-11 items-center gap-3 px-2 py-1.5">
        <DidIcon did={did} />
        <button type="button" disabled={!more} aria-expanded={more ? open : undefined} onClick={() => setOpen(!open)} className="min-w-0 flex-1 rounded text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50">
          <span className="flex min-w-0 items-center gap-1.5">
            {did.state !== "done" && !did.undone && <CircleAlert className="size-3 shrink-0 text-coral" aria-hidden />}
            <span className={cn("truncate text-[13px]", did.undone && "text-muted-foreground line-through decoration-faint")} title={did.text}>{did.text}</span>
          </span>
          {did.about && <span className="block truncate text-[11.5px] text-muted-foreground" title={did.about}>{did.about}</span>}
        </button>
        <span className="w-[58px] shrink-0 text-right text-[11.5px] text-muted-foreground tabular">{clock(did.at)}</span>
        <span className={cn("w-[60px] shrink-0 text-right", tight && "empty:hidden")}>
          {did.undone ? (
            <span className="text-[11.5px] text-muted-foreground">Undone</span>
          ) : did.undo ? (
            <Button size="xs" variant="ghost" disabled={writing[target]} onClick={undo} className="rounded-full text-muted-foreground active:scale-[0.97]"><Undo2 /> Undo</Button>
          ) : null}
        </span>
      </div>
      {errors[target] && <p role="alert" className="pr-2 pb-1.5 pl-11 text-[11.5px] text-destructive">{errors[target]}</p>}
      {open && more && (
        <div className="flex items-start gap-3 pr-2 pb-2 pl-11 text-[12px] text-pretty text-muted-foreground">
          {did.why && <p className="min-w-0 flex-1 wrap-anywhere">{did.why}</p>}
          {openItem && <button type="button" onClick={openItem} className="ml-auto flex shrink-0 items-center rounded font-medium text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/50">Open<ChevronRight className="size-3.5" /></button>}
        </div>
      )}
    </div>
  )
}
