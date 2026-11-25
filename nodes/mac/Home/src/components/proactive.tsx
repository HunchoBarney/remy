import { useState } from "react"
import { AnimatePresence, motion } from "motion/react"
import { BellRing, CalendarClock, Info, MoreHorizontal, Reply, Sparkles, Sun } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import type { Suggestion } from "@/bridge/types"
import { clock as timeOf } from "@/lib/format"
import { clock } from "@/lib/clock"
import { spring, useClient, useRemyState } from "@/state"
import { AppLogo } from "./app-logo"

const PAGE = 8
const kinds = {
  nudge: { icon: BellRing, label: "Heads up", tone: "text-blue bg-blue/10 dark:bg-blue/16" },
  follow_up: { icon: Reply, label: "Follow-up", tone: "text-coral bg-coral/10 dark:bg-coral/16" },
  offer: { icon: Sparkles, label: "I can do this", tone: "text-lime-700 bg-lime-500/12 dark:text-lime-400" },
  brief: { icon: Sun, label: "Brief", tone: "text-amber-600 bg-amber-500/12 dark:text-amber-400" },
}

function Why({ s }: { s: Suggestion }) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button size="icon-xs" variant="ghost" aria-label={`Why Remy suggests “${s.title}”`} className="size-6 rounded-full text-faint hover:text-foreground"><Info className="size-3.5" /></Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-64 p-3 text-[12.5px] leading-[18px]">
        <p className="font-medium">Why this is here</p>
        <p className="mt-1 text-muted-foreground">{s.why}</p>
      </PopoverContent>
    </Popover>
  )
}

function More({ s }: { s: Suggestion }) {
  const client = useClient()
  const act = (action: "dismiss" | "snooze" | "never", until?: number) => client.send({ type: "suggestion.act", suggestion: s.id, action, until }, `suggestion-${s.id}`)
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="icon-xs" variant="ghost" aria-label={`More for “${s.title}”`} className="size-6 rounded-full text-faint hover:text-foreground"><MoreHorizontal className="size-3.5" /></Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-60">
        <DropdownMenuItem onSelect={() => act("dismiss")}>Dismiss</DropdownMenuItem>
        {s.kind !== "brief" && <DropdownMenuItem onSelect={() => act("snooze", clock() + 3_600_000)}>Remind me in an hour</DropdownMenuItem>}
        {s.rule && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => { act("never"); toast(`Remy won't suggest ${s.rule!.label}`, { description: "Turn it back on in Settings → Proactive." }) }}>Stop suggesting {s.rule.label}</DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function Brief({ s }: { s: Suggestion }) {
  const client = useClient()
  const { apps } = useRemyState()
  const logo = new Map(apps.map((a) => [a.slug, a.logo]))
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button size="xs" className="h-6 rounded-full px-2.5 text-[11.5px] active:scale-[0.97]">Open</Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-80 p-1.5">
        <ul>
          {s.items?.map((i) => (
            <li key={i.title}>
              <button onClick={() => client.send({ type: "open", target: i.url ?? i.app })} className="flex w-full items-start gap-2.5 rounded-md px-2 py-1.5 text-left hover:bg-muted/60">
                <AppLogo src={logo.get(i.app) ?? `https://logos.composio.dev/api/${i.app}`} name={i.app} className="mt-px size-4 rounded" />
                <span className="min-w-0 flex-1">
                  <span className="block text-[12.5px]">{i.title}</span>
                  <span className="block text-[11.5px] text-muted-foreground">{i.why}</span>
                </span>
                {i.due_at && <span className="flex shrink-0 items-center gap-1 text-[11px] text-coral tabular"><CalendarClock className="size-3" />{timeOf(i.due_at)}</span>}
              </button>
            </li>
          ))}
        </ul>
      </PopoverContent>
    </Popover>
  )
}

function Card({ s }: { s: Suggestion }) {
  const client = useClient()
  const k = kinds[s.kind]
  return (
    <div className="flex h-full flex-col rounded-xl border bg-card px-3 pt-2 pb-2.5">
      <div className="flex items-center gap-1.5">
        <span className={`inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-px text-[10.5px] font-medium whitespace-nowrap ${k.tone}`}><k.icon className="size-2.5" strokeWidth={2.25} />{k.label}</span>
        {s.expires_at && <span className="min-w-0 truncate text-[10.5px] text-faint tabular">until {timeOf(s.expires_at)}</span>}
        <span className="ml-auto -mr-1.5 flex shrink-0"><Why s={s} /><More s={s} /></span>
      </div>
      <p className="mt-1 truncate text-[13px] font-medium" title={s.title}>{s.title}</p>
      <p className="truncate text-[11.5px] text-muted-foreground" title={s.detail}>{s.detail ?? s.why}</p>
      <div className="mt-2">
        {s.kind === "brief" ? <Brief s={s} /> : s.offer && (
          <Button size="xs" variant="secondary" className="h-6 rounded-full px-2.5 text-[11.5px] active:scale-[0.97]" onClick={() => { client.send({ type: "suggestion.act", suggestion: s.id, action: "accept" }, `suggestion-${s.id}`); toast(s.offer!.label, { description: s.offer!.request }) }}>{s.offer.label}</Button>
        )}
      </div>
    </div>
  )
}

export function Proactive({ onSettings }: { onSettings: () => void }) {
  const { suggestions, proactive } = useRemyState()
  const [all, setAll] = useState(false)
  if ((proactive && !proactive.on) || !suggestions.length) return null
  const shown = all ? suggestions : suggestions.slice(0, PAGE)
  return (
    <section aria-label="From Remy" className="mt-5">
      <div className="mb-1.5 flex h-6 items-center justify-between px-1">
        <h2 className="text-[11.5px] font-semibold tracking-[0.02em] text-muted-foreground">From Remy</h2>
        <Button size="xs" variant="ghost" className="h-6 rounded-full text-[11.5px] text-muted-foreground" onClick={onSettings}>Settings</Button>
      </div>
      <motion.div layout className="grid grid-cols-2 gap-2 lg:grid-cols-4">
        <AnimatePresence initial={false} mode="popLayout">
          {shown.map((s) => (
            <motion.div layout key={s.id} initial={{ opacity: 0, scale: 0.97 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.97, transition: { duration: 0.14 } }} transition={spring}>
              <Card s={s} />
            </motion.div>
          ))}
        </AnimatePresence>
      </motion.div>
      {suggestions.length > PAGE && (
        <Button size="xs" variant="ghost" className="mt-1.5 rounded-full text-[11.5px] text-muted-foreground" onClick={() => setAll(!all)}>{all ? "Show fewer" : `Show ${suggestions.length - PAGE} more`}</Button>
      )}
    </section>
  )
}
