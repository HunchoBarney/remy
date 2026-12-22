import { ChevronRight } from "lucide-react"
import { Button } from "@/components/ui/button"
import { useAway } from "@/lib/away"
import { useRemyState } from "@/state"
import { Section } from "./cards"
import { DidRow } from "./did"

/** The newest few things Remy and its bots did while the window was away; nothing when there are none. */
export function SinceYouLooked({ onAll, limit = 3 }: { onAll: () => void; limit?: number }) {
  const { did } = useRemyState()
  const away = useAway()
  const rows = did?.items.filter(({ at }) => away(at)) ?? []
  if (!rows.length) return null
  return (
    <Section title="Since you last looked" action={<Button size="xs" variant="ghost" onClick={onAll}>{rows.length > limit ? <><span className="tabular">{rows.length - limit}</span> more</> : "Activity"} <ChevronRight /></Button>}>
      {rows.slice(0, limit).map((row) => <DidRow key={row.id} did={row} tight />)}
    </Section>
  )
}
