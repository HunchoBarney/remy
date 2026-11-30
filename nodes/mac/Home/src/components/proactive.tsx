import { useState } from "react"
import { AnimatePresence, motion } from "motion/react"
import { toast } from "sonner"
import { ThumbsDown, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import type { Suggestion } from "@/bridge/types"
import { openDetail } from "@/lib/detail"
import { logoOf, PersonAvatar } from "./person"
import { AppLogo } from "./app-logo"
import { appName } from "./evidence"
import { clock as timeOf } from "@/lib/format"
import { clock } from "@/lib/clock"
import { cn } from "@/lib/utils"
import { spring, useClient, useRemyState } from "@/state"
import { Section } from "./cards"
import { suggestionKinds } from "./details"
import { PressRow, RowActions } from "./press-row"

/** What the offer came from, as one line: the newest message the brain cites as its source, then where and when. */
function originOf(s: Suggestion) {
  const m = s.source?.at(-1)
  return m && { text: `${m.from.you ? "You" : m.from.name.split(" ")[0]}: “${m.text}”`, app: m.app, at: m.at }
}

function Origin({ s, className }: { s: Suggestion; className?: string }) {
  const o = originOf(s)
  if (!o) return null
  const day = (ms: number) => new Date(ms).toDateString()
  const yesterday = clock() - 86_400_000
  const at = day(o.at) === day(clock()) ? timeOf(o.at) : day(o.at) === day(yesterday) ? "yesterday" : new Date(o.at).toLocaleDateString("en-US", { weekday: "long" })
  return (
    <p className={cn("flex min-w-0 items-start gap-1.5 text-meta text-muted-foreground", className)}>
      <AppLogo src={logoOf(o.app)} name={appName(o.app)} className="mt-px size-3.5 shrink-0 rounded-[3px]" />
      <span className="min-w-0">
        <span className="line-clamp-2 text-pretty">{o.text}</span>
        <span className="block truncate tabular text-faint">{appName(o.app).replace(/^./, (c) => c.toUpperCase())}, {at}</span>
      </span>
    </p>
  )
}

/** A catch-up's header: who needs him, as faces, then the app and the newest message's time. */
function People({ s }: { s: Suggestion }) {
  const people = [...new Map((s.source ?? []).filter((m) => !m.from.you).map((m) => [m.from.name, m.from])).values()].slice(0, 3)
  const newest = s.source?.at(-1)
  return (
    <p className="flex min-w-0 items-center gap-2 text-meta text-muted-foreground">
      <span className="flex shrink-0 -space-x-1.5">{people.map((p) => <PersonAvatar key={p.name} person={p} size="sm" className="size-5 ring-2 ring-card" />)}</span>
      <span className="truncate">{appName(newest?.app ?? "slack").replace(/^./, (c) => c.toUpperCase())}{newest && <span className="tabular text-faint">, {timeOf(newest.at)}</span>}</span>
    </p>
  )
}

const accept = (client: ReturnType<typeof useClient>, s: Suggestion) => {
  if (s.draft) return openDetail({ kind: "suggestion", id: s.id })
  client.send({ type: "suggestion.act", suggestion: s.id, action: "accept" }, `suggestion-${s.id}`)
  toast(s.offer!.label)
}

function Feedback({ s }: { s: Suggestion }) {
  const client = useClient()
  const { features } = useRemyState()
  const less = () => {
    client.send({ type: "suggestion.feedback", suggestion: s.id, less: s.rule ? "rule" : "kind" }, `suggestion-${s.id}`)
    toast("Fewer like this", { description: s.rule?.label ?? suggestionKinds[s.kind].label, action: { label: "Undo", onClick: () => client.send({ type: "suggestion.feedback", suggestion: s.id, less: null }, `suggestion-${s.id}`) } })
  }
  const buttons = [
    ...(features.includes("suggestion.feedback") ? [{ label: "Less like this", Icon: ThumbsDown, run: less }] : []),
    { label: "Dismiss", Icon: X, run: () => client.send({ type: "suggestion.act", suggestion: s.id, action: "dismiss" }, `suggestion-${s.id}`) },
  ]
  return (
    <RowActions className="absolute top-1.5 right-1.5 gap-0.5 opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100">
      {buttons.map(({ label, Icon, run }) => (
        <Tooltip key={label}>
          <TooltipTrigger asChild><Button size="icon-xs" variant="ghost" aria-label={label} className="rounded-full text-muted-foreground" onClick={run}><Icon /></Button></TooltipTrigger>
          <TooltipContent>{label}</TooltipContent>
        </Tooltip>
      ))}
    </RowActions>
  )
}

/** Home's From Remy: a card per suggestion, led by the person or file it's about. */
function Card({ s }: { s: Suggestion }) {
  const client = useClient()
  const k = suggestionKinds[s.kind]
  const face = s.source?.find((m) => !m.from.you) ?? s.source?.[0]
  const thumb = s.files?.find((f) => f.preview)
  return (
    <PressRow label={`${k.label}: ${s.title}`} detail={{ kind: "suggestion", id: s.id }} className="h-full gap-3 border bg-card p-2.5 shadow-[0_1px_2px_rgb(0_0_0/0.04)] hover:border-[var(--border-strong)] hover:bg-card">
      <Feedback s={s} />
      <div className="flex min-w-0 flex-1 flex-col self-stretch">
        {s.catchup ? <People s={s} /> : originOf(s) ? <Origin s={s} /> : <p className="flex items-center gap-1.5 text-meta text-muted-foreground">{face ? <PersonAvatar person={face.from} size="sm" className="-my-1 mr-0.5 size-5" /> : <span className={cn("size-1.5 rounded-full", k.dot)} aria-hidden />}{k.label}</p>}
        <p className="mt-1.5 line-clamp-2 text-body font-medium text-pretty">{s.title}</p>
        <div className="mt-auto flex items-center gap-2 pt-1.5">
          {s.detail && (s.catchup || !originOf(s)) && <p className="min-w-0 flex-1 truncate text-small text-muted-foreground">{s.detail}</p>}
          {s.offer && s.kind !== "brief" && (
            <RowActions className="ml-auto">
              <Button size="xs" variant="pill" className="rounded-full px-2.5" onClick={() => accept(client, s)}>{s.offer.label}</Button>
            </RowActions>
          )}
        </div>
      </div>
      {thumb && <img src={thumb.preview} alt="" className="h-[54px] w-[44px] shrink-0 self-end rounded-[6px] border bg-white object-cover" draggable={false} />}
    </PressRow>
  )
}

function Row({ s }: { s: Suggestion }) {
  const client = useClient()
  const k = suggestionKinds[s.kind]
  const face = s.source?.find((m) => !m.from.you) ?? s.source?.[0]
  return (
    <PressRow label={`${k.label}: ${s.title}`} detail={{ kind: "suggestion", id: s.id }} className="items-center">
      <Feedback s={s} />
      {face ? <PersonAvatar person={face.from} app={face.app} size="sm" /> : <span className="grid size-6 shrink-0 place-items-center"><span className={cn("size-1.5 rounded-full", k.dot)} aria-hidden /></span>}
      <div className="min-w-0 flex-1">
        <p className="truncate text-body font-medium">{s.title}</p>
        {originOf(s) ? <Origin s={s} className="mt-0.5" /> : s.detail && <p className="truncate text-small text-muted-foreground">{s.detail}</p>}
      </div>
      {s.offer && s.kind !== "brief" && (
        <RowActions className="opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100">
          <Button size="xs" variant="pill" className="rounded-full px-2.5" onClick={() => accept(client, s)}>{s.offer.label}</Button>
        </RowActions>
      )}
    </PressRow>
  )
}

/** What Remy noticed or offers; each row or card opens its evidence. */
export function Proactive({ limit = 3, cards }: { limit?: number; cards?: boolean }) {
  const { suggestions, proactive } = useRemyState()
  const [all, setAll] = useState(false)
  const sourced = suggestions.filter((s) => s.kind === "brief" || originOf(s))
  if ((proactive && !proactive.on) || !sourced.length) return null
  const shown = all && !cards ? sourced : sourced.slice(0, limit)
  return (
    <Section
      title="From Remy"
      action={!cards && sourced.length > limit ? <Button size="xs" variant="ghost" className="rounded-full text-muted-foreground" onClick={() => setAll(!all)}>{all ? "Show fewer" : `All ${sourced.length}`}</Button> : undefined}
    >
      <ul className={cn(cards && "grid grid-cols-1 gap-2 px-3 @[480px]/home:grid-cols-3")}>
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
