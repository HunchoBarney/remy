import { useState } from "react"
import { AnimatePresence, motion } from "motion/react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import type { Suggestion } from "@/bridge/types"
import { openDetail } from "@/lib/detail"
import { PersonAvatar } from "./person"
import { cn } from "@/lib/utils"
import { spring, useClient, useRemyState } from "@/state"
import { Section } from "./cards"
import { suggestionKinds } from "./details"
import { PressRow, RowActions } from "./press-row"

const accept = (client: ReturnType<typeof useClient>, s: Suggestion) => {
  if (s.draft) return openDetail({ kind: "suggestion", id: s.id })
  client.send({ type: "suggestion.act", suggestion: s.id, action: "accept" }, `suggestion-${s.id}`)
  toast(s.offer!.label)
}

/** The Desk direction's From Remy: a card per suggestion, led by the person or file it's about. */
function Card({ s }: { s: Suggestion }) {
  const client = useClient()
  const k = suggestionKinds[s.kind]
  const face = s.source?.find((m) => !m.from.you) ?? s.source?.[0]
  const thumb = s.files?.find((f) => f.preview)
  return (
    <PressRow label={`${k.label}: ${s.title}`} detail={{ kind: "suggestion", id: s.id }} className="h-full gap-3 border bg-card p-3 shadow-[0_1px_2px_rgb(0_0_0/0.04)] hover:border-[var(--border-strong)] hover:bg-card">
      <div className="flex min-w-0 flex-1 flex-col self-stretch">
        <p className="flex items-center gap-1.5 text-meta text-muted-foreground"><span className={cn("size-1.5 rounded-full", k.dot)} aria-hidden />{k.label}</p>
        <p className="mt-1.5 line-clamp-2 text-body font-medium text-pretty">{s.title}</p>
        {s.detail && <p className="mt-0.5 line-clamp-1 text-small text-muted-foreground">{s.detail}</p>}
        <div className="mt-auto flex items-center gap-2 pt-2.5">
          {face && <PersonAvatar person={face.from} app={face.app} size="sm" />}
          {s.offer && s.kind !== "brief" && (
            <RowActions className="ml-auto">
              <Button size="xs" variant="secondary" className="rounded-full px-2.5" onClick={() => accept(client, s)}>{s.offer.label}</Button>
            </RowActions>
          )}
        </div>
      </div>
      {thumb && <img src={thumb.preview} alt="" className={cn("shrink-0 rounded-[7px] border bg-white object-cover", thumb.kind === "slides" ? "h-[54px] w-[96px]" : "h-[72px] w-[58px]")} draggable={false} />}
    </PressRow>
  )
}

function Row({ s }: { s: Suggestion }) {
  const client = useClient()
  const k = suggestionKinds[s.kind]
  const face = s.source?.find((m) => !m.from.you) ?? s.source?.[0]
  return (
    <PressRow label={`${k.label}: ${s.title}`} detail={{ kind: "suggestion", id: s.id }} className="items-center">
      {face ? <PersonAvatar person={face.from} app={face.app} size="sm" /> : <span className="grid size-6 shrink-0 place-items-center"><span className={cn("size-1.5 rounded-full", k.dot)} aria-hidden /></span>}
      <div className="min-w-0 flex-1">
        <p className="truncate text-body font-medium">{s.title}</p>
        {s.detail && <p className="truncate text-small text-muted-foreground">{s.detail}</p>}
      </div>
      {s.offer && s.kind !== "brief" && (
        <RowActions className="opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100">
          <Button size="xs" variant="secondary" className="rounded-full px-2.5" onClick={() => accept(client, s)}>{s.offer.label}</Button>
        </RowActions>
      )}
    </PressRow>
  )
}

/** What Remy noticed or offers; each row or card opens its evidence. */
export function Proactive({ limit = 3, cards }: { limit?: number; cards?: boolean }) {
  const { suggestions, proactive } = useRemyState()
  const [all, setAll] = useState(false)
  if ((proactive && !proactive.on) || !suggestions.length) return null
  const shown = all ? suggestions : suggestions.slice(0, limit)
  return (
    <Section
      title="From Remy"
      action={suggestions.length > limit ? <Button size="xs" variant="ghost" className="rounded-full text-muted-foreground" onClick={() => setAll(!all)}>{all ? "Show fewer" : `All ${suggestions.length}`}</Button> : undefined}
    >
      <ul className={cn(cards && "grid grid-cols-1 gap-2 px-3 lg:grid-cols-2")}>
        <AnimatePresence initial={false}>
          {shown.map((s) => cards ? (
            <motion.li key={s.id} layout initial={{ opacity: 0, scale: 0.98 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.98 }} transition={spring}>
              <Card s={s} />
            </motion.li>
          ) : (
            <motion.li key={s.id} layout="position" initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }} exit={{ opacity: 0, height: 0 }} transition={spring} className="overflow-hidden">
              <Row s={s} />
            </motion.li>
          ))}
        </AnimatePresence>
      </ul>
    </Section>
  )
}
