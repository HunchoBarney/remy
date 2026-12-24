import { useEffect, useRef, useState } from "react"
import { ArrowRight, Check, ChevronRight, CircleAlert, CircleStop, Undo2 } from "lucide-react"
import { AppIcon } from "@/components/app-icon"
import { Section } from "@/components/cards"
import { useDirectory } from "@/components/contact-search"
import { InlineError } from "@/components/inline-error"
import { Button } from "@/components/ui/button"
import { useAway } from "@/lib/away"
import { emailKey } from "@/lib/contacts"
import { clock as timeOf, dayLabel } from "@/lib/format"
import { cn } from "@/lib/utils"
import { useClient, useRemyState } from "@/state"
import type { Did } from "@/work/model"
import { useRun, useStore, useWork } from "@/work/store"
import { agentOf, AppMark, BotFace, Face, useMinute } from "./bits"
import { issuePlace, type Route } from "./route"

/** Where a row leads: its issue, its conversation, its bot, or the page it is about. Named for what each is, never for what he asked there. */
function useLinks(did: Did, route: Route) {
  const work = useWork()
  const client = useClient()
  const { thread: id, item } = did
  const issue = work.issues.find((i) => (item?.kind === "issue" ? i.id === item.id : Boolean(id) && i.threads.includes(id!)))
  const bot = item?.kind === "agent" ? agentOf(work, item.id) : undefined
  const url = item?.url?.startsWith("https://") ? item.url : undefined
  return [
    ...(issue ? [{ label: "Open issue", go: () => route.go(issuePlace(issue)) }] : []),
    ...(id ? [{ label: "Open conversation", go: () => route.open(work.threads.find((t) => t.id === id) ?? { id }) }] : []),
    ...(bot ? [{ label: "Open bot", go: () => route.go({ area: "bots", id: bot.id }) }] : []),
    ...(url && !did.undone ? [{ label: item?.kind === "pull_request" ? "Open pull request" : "Open", go: () => { client.send({ type: "open", target: url }) } }] : []),
  ]
}

/** The app it was done in, a connected one or one on his Mac. */
const App = ({ app, className }: { app: string; className: string }) => /^[a-z]/.test(app) ? <AppMark slug={app} className={className} /> : <AppIcon app={app} className={cn("bg-transparent", className)} />
const appOf = (did: Did) => did.app?.toLowerCase() === "remy" ? undefined : did.app

/** The bot that did it; for Remy, the app he did it in. */
function Who({ did, wrong }: { did: Did; wrong?: string }) {
  const agent = agentOf(useWork(), did.agent)
  if (did.agent !== "remy") return <Face agent={agent} size={22} className="mt-0.5" />
  const app = appOf(did)
  return <span className="mt-0.5 grid size-[22px] shrink-0 place-items-center">{app ? <App app={app} className="size-[18px]" /> : did.stopped ? <CircleStop className="size-4 text-muted-foreground" aria-hidden /> : !wrong && <Check className="size-4 text-muted-foreground" aria-hidden />}</span>
}

const ADDRESS = /“[^”]*”|[^\s“”<>(),;:"]+@[\w-]+(?:\.[\w-]+)+/g
/** A row's line with the people in his contacts by name, and the addresses they stand for. A name someone gave himself keeps his address beside it, and what is quoted is left as it was written. */
function useNamed(text: string) {
  const { addresses, cards, contacts } = useDirectory()
  const macAllowed = useRemyState().settings?.contacts
  const sent: string[] = []
  let unknown = false
  const line = text.replace(ADDRESS, (found) => {
    if (found.startsWith("“")) return found
    const key = emailKey(found), name = cards.get(key), called = addresses.get(key)
    if (name) sent.push(found)
    else unknown = true
    return name ?? (called ? `${called} (${found})` : found)
  })
  useEffect(() => { if (unknown) contacts.openMac(macAllowed) }, [contacts, macAllowed, unknown])
  return { line, sent }
}

/** One thing done: who, what, for which mail, event or task, when. The reason is there when he opens it. */
export function DidRow({ did, route }: { did: Did; route: Route }) {
  const run = useRun()
  const [open, setOpen] = useState(false)
  const links = useLinks(did, route)
  const app = appOf(did)
  const { line, sent } = useNamed(did.text)
  const about = did.about ?? (did.task && !did.text.includes(did.task) ? did.task : undefined)
  const more = Boolean(did.why || links.length || sent.length)
  const wrong = did.undone || !did.state || did.state === "done" ? undefined : did.state === "failed" ? "Failed" : "Not confirmed"
  return (
    <div className="group @container/did rounded-row transition-colors hover:bg-muted/60">
      <div className="flex items-start gap-2.5 px-2 py-1.5">
        <Who did={did} wrong={wrong} />
        <button disabled={!more} aria-expanded={more ? open : undefined} onClick={() => setOpen(!open)} className="min-w-0 flex-1 rounded text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50">
          <span className={cn("line-clamp-2 text-body font-medium text-pretty", did.undone && "text-muted-foreground line-through decoration-faint")}>{wrong && <span className="mr-1.5 inline-flex items-center gap-1 align-bottom text-small text-coral"><CircleAlert className="size-3" aria-hidden />{wrong}</span>}{line}</span>
          {about && <span className="flex items-center gap-1.5 text-small text-muted-foreground">{app && did.agent !== "remy" && <App app={app} className="size-3" />}<span className="truncate">{about}</span></span>}
        </button>
        <span className={cn("relative shrink-0 text-small text-faint tabular", did.undo && !did.undone && "@max-[420px]/did:group-hover:hidden @max-[420px]/did:group-focus-within:hidden")}>{timeOf(did.at)}</span>
        {did.undo && !did.undone && <Button size="xs" variant="ghost" className="-my-0.5 text-muted-foreground @max-[420px]/did:sr-only @max-[420px]/did:group-hover:not-sr-only @max-[420px]/did:group-focus-within:not-sr-only" onClick={() => void run({ type: "did.undo", did: did.id })}><Undo2 /> Undo</Button>}
      </div>
      {open && more && (
        <div className="pr-3 pb-2 pl-[42px] text-small text-pretty text-muted-foreground">
          {sent.length > 0 && <span className="block wrap-anywhere">{sent.join(", ")}</span>}
          {did.why}
          {links.length > 0 && <span className="mt-1 flex flex-wrap gap-x-3">{links.map((link) => <button key={link.label} onClick={link.go} className="flex items-center rounded font-medium text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/50">{link.label}<ChevronRight className="size-3.5" /></button>)}</span>}
        </div>
      )}
    </div>
  )
}

/** What was done, for Home, with what happened while he was away on top. */
export function Done({ route }: { route: Route }) {
  const work = useWork()
  const away = useAway()
  const limit = 5
  const fresh = work.did.filter((d) => away(d.at))
  const rest = work.did.filter((d) => !away(d.at)).slice(0, Math.max(limit - fresh.length, 2))
  const part = (title: string, rows: Did[], more = 0) => (
    <Section title={title} action={<Button size="xs" variant="ghost" onClick={() => route.go({ area: "home", page: "did" })}>{more ? <><span className="tabular">{more}</span> more</> : "All"} <ArrowRight /></Button>}>
      <div className="px-1">{rows.map((d) => <DidRow key={d.id} did={d} route={route} />)}</div>
    </Section>
  )
  return <>{fresh.length > 0 && part("Since you last looked", fresh.slice(0, limit), Math.max(fresh.length - limit, 0))}{rest.length > 0 && part("What Remy did", rest)}</>
}

/** Reads further back as he reaches the end. */
function Older() {
  const { did, moreDid, didError } = useWork()
  const { source } = useStore()
  const end = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = end.current
    if (!el || !moreDid || typeof IntersectionObserver === "undefined") return
    const seen = new IntersectionObserver(([entry]) => { if (entry.isIntersecting) source.olderDid?.() })
    seen.observe(el)
    return () => seen.disconnect()
  }, [source, moreDid, did.length])
  return <div ref={end}>
    <InlineError message={didError} onRetry={() => source.olderDid?.()} />
    {moreDid && <Button size="xs" variant="ghost" className="rounded-full text-muted-foreground" onClick={() => source.olderDid?.()}>Show earlier</Button>}
  </div>
}

/** Everything Remy and the bots did, by day. */
export function DidView({ route }: { route: Route }) {
  const work = useWork()
  const now = useMinute()
  const [who, setWho] = useState("")
  const list = work.did.filter((d) => !who || d.agent === who)
  const days = [...new Set(list.map((d) => dayLabel(d.at, now)))]
  const agents = work.agents.filter((a) => work.did.some((d) => d.agent === a.id))
  return (
    <div className="h-full overflow-y-auto px-6 pb-10">
      <div className="mx-auto max-w-[720px]">
        <div role="tablist" aria-label="Who" className="mb-3 flex flex-wrap gap-1">
          {[{ id: "", name: "Everyone" }, ...agents].map((a) => <button key={a.id} role="tab" aria-selected={who === a.id} onClick={() => setWho(a.id)} className="flex h-[24px] items-center gap-1.5 rounded-full px-2.5 text-small font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 aria-selected:bg-foreground/[0.07] aria-selected:text-foreground">{"face" in a && <BotFace agent={a} size={16} />}{a.name}</button>)}
        </div>
        {days.map((day) => <section key={day} aria-label={day} className="mb-5"><h3 className="mb-0.5 px-2 text-small font-semibold text-muted-foreground">{day}</h3>{list.filter((d) => dayLabel(d.at, now) === day).map((d) => <DidRow key={d.id} did={d} route={route} />)}</section>)}
        {!list.length && !work.moreDid && <p className="px-2 text-body text-muted-foreground">Nothing yet</p>}
        <Older />
      </div>
    </div>
  )
}
