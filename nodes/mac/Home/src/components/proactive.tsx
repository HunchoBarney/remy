import { useState } from "react"
import { AnimatePresence, motion } from "motion/react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import type { Suggestion } from "@/bridge/types"
import { openDetail } from "@/lib/detail"
import { cn } from "@/lib/utils"
import { spring, useClient, useRemyState } from "@/state"
import { Section } from "./cards"
import { suggestionKinds } from "./details"
import { PressRow, RowActions } from "./press-row"

function Row({ s }: { s: Suggestion }) {
  const client = useClient()
  const k = suggestionKinds[s.kind]
  return (
    <PressRow label={`${k.label}: ${s.title}`} onPress={() => openDetail({ kind: "suggestion", id: s.id })} className="items-center">
      <span className={cn("size-1.5 shrink-0 rounded-full", k.dot)} aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="truncate text-body font-medium">{s.title}</p>
        {s.detail && <p className="truncate text-small text-muted-foreground">{s.detail}</p>}
      </div>
      {s.offer && s.kind !== "brief" && (
        <RowActions className="opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100">
          <Button size="xs" variant="secondary" className="rounded-full px-2.5" onClick={() => { client.send({ type: "suggestion.act", suggestion: s.id, action: "accept" }, `suggestion-${s.id}`); toast(s.offer!.label, { description: s.offer!.request }) }}>{s.offer.label}</Button>
        </RowActions>
      )}
    </PressRow>
  )
}

/** What Remy noticed or offers, as a quiet list; each row opens the action and the why. */
export function Proactive({ limit = 3 }: { limit?: number }) {
  const { suggestions, proactive } = useRemyState()
  const [all, setAll] = useState(false)
  if ((proactive && !proactive.on) || !suggestions.length) return null
  const shown = all ? suggestions : suggestions.slice(0, limit)
  return (
    <Section
      title="From Remy"
      action={suggestions.length > limit ? <Button size="xs" variant="ghost" className="rounded-full text-muted-foreground" onClick={() => setAll(!all)}>{all ? "Show fewer" : `All ${suggestions.length}`}</Button> : undefined}
    >
      <ul>
        <AnimatePresence initial={false}>
          {shown.map((s) => (
            <motion.li key={s.id} layout="position" initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }} exit={{ opacity: 0, height: 0 }} transition={spring} className="overflow-hidden">
              <Row s={s} />
            </motion.li>
          ))}
        </AnimatePresence>
      </ul>
    </Section>
  )
}
