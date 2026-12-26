import { useContext, useEffect, useRef, useState, type ReactNode } from "react"
import { useIsPresent } from "motion/react"
import { CircleHelp, CreditCard, GitMerge, KeyRound, Mail, MessageCircleQuestion, Pencil, Phone, SquareTerminal, Trash2, type LucideIcon } from "lucide-react"
import { AnimatePresence } from "@/components/in-place"
import { DetailCard } from "@/components/detail-card"
import { MovingRow } from "@/components/moving-row"
import { PersonAvatar } from "@/components/person"
import { Fits, Mark, NewRows, Row, RowButton } from "@/components/row"
import { Button } from "@/components/ui/button"
import { useWords } from "@/hooks/use-words"
import { emailKey } from "@/lib/contacts"
import { ago } from "@/lib/format"
import { cn } from "@/lib/utils"
import { useClient } from "@/state"
import { wordsOf, type Request, type RequestKind } from "@/work/model"
import { useStore, useWork } from "@/work/store"
import { agentOf, BotFace, useMinute } from "./bits"
import { RequestCard, type Filled } from "./request"
import type { Route } from "./route"

const icons: Record<RequestKind, LucideIcon> = { send: Mail, merge: GitMerge, spend: CreditCard, delete: Trash2, access: KeyRound, command: SquareTerminal, call: Phone, question: MessageCircleQuestion }

/** As much as a row shows without cutting it. */
const short = (text: string) => text.length <= 200 && text.split("\n").length <= 4
const factOf = (request: Request, label: string) => request.facts?.find((f) => f.label === label)?.value.trim()

/** The email a request sends, when a row can show all of it: from, to one person, what about, and every word. */
function shortMail(request: Request) {
  const { mail, facts = [] } = request
  const words = request.edited ?? wordsOf(request), to = factOf(request, "To")
  if (!mail?.edit || !words?.trim() || !to || /[\s,;<>]/.test(to)) return undefined
  if (facts.some((f) => !["From", "To", "Subject", "Signature", mail.edit].includes(f.label))) return undefined
  const signature = factOf(request, "Signature"), all = [words, signature].filter(Boolean).join("\n")
  return short(all) ? { to, words: all, from: factOf(request, "From"), about: factOf(request, "Subject") ?? mail.about?.label } : undefined
}

/** What a yes agrees to besides the title, when a row can show all of it. Otherwise he reads it in the card first. */
export function wholeOf(request: Request) {
  if (request.closed || request.before || request.kind === "command" || request.questions) return undefined
  if (request.mail) return shortMail(request)
  const words = [request.detail, ...(request.facts ?? []).map((f) => `${f.label}: ${f.value}`)].filter(Boolean).join(" · ")
  return short(words) ? { words } : undefined
}

const field = "h-[26px] min-w-0 flex-1 rounded-full bg-muted px-3 text-body outline-none focus-visible:ring-2 focus-visible:ring-ring/50"

/** One "needs you" in a list. Its yes is here only when all of what it agrees to is; everything about it is in the card the row opens. */
export function RequestRow({ request, route }: { request: Request; route: Route }) {
  const work = useWork()
  const { run, edit } = useStore()
  const { words } = useClient()
  const root = useContext(NewRows)
  const present = useIsPresent()
  const now = useMinute()
  const [open, setOpen] = useState(false)
  const [writing, setWriting] = useState(false)
  /** `late`: it just took the place of the one before it, so a press meant for that one must not answer it. */
  const [at, setAt] = useState({ id: request.id, late: false })
  if (at.id !== request.id) setAt({ id: request.id, late: true })
  useEffect(() => {
    if (!at.late) return
    const settled = setTimeout(() => setAt((now) => ({ ...now, late: false })), 600)
    return () => clearTimeout(settled)
  }, [at])
  const place = "answer:" + request.id
  const [filled, setFilled] = useWords<Filled>(place)
  const agent = agentOf(work, request.agent), thread = work.threads.find((t) => t.id === request.thread)
  const whole = wholeOf(request), mail = request.mail && shortMail(request)
  const show = () => setOpen(true)
  const once = (go: () => void) => (e: React.MouseEvent) => { if (e.detail < 2) go() }
  const say = (yes: boolean) => void run({ type: "request.answer", request: request.id, yes, ...(yes && request.edited !== undefined && { text: request.edited }) })
  const one = request.questions?.length === 1 && !request.questions[0].several ? request.questions[0] : undefined
  const options = one?.options?.length && one.options.length <= 3 && one.options.join("").length <= 36 && short(request.detail ?? "") ? one.options : undefined
  const answer = (id: string, text: string) => void run({ type: "request.answer", request: request.id, answers: { [id]: [text] } }).then((taken) => { if (taken) words.set(place, undefined) })
  const typed = one ? filled?.typed[one.id] ?? "" : ""
  const inline = one && (options ? one.open : !one.options) && (writing || Boolean(typed.trim()))

  const act = (label: string, onClick: (e: React.MouseEvent) => void, variant: "pill" | "destructive" = "pill") => <RowButton key={label} variant={variant} onClick={onClick}>{label}</RowButton>
  const actions: ReactNode = request.closed ? act("Dismiss", () => edit(request)) : options ? options.map((o) => act(o, once(() => answer(one!.id, o))))
    : request.questions ? !inline && act("Answer", one && !one.options ? () => setWriting(true) : show)
    : whole ? act(request.yes, once(() => say(true)), request.kind === "delete" ? "destructive" : "pill") : act("Review", show)
  const more: ReactNode = !request.closed && options && one?.open && !inline ? <Button size="icon-xs" variant="ghost" aria-label="Something else" title="Something else" className="rounded-full text-muted-foreground" onClick={() => setWriting(true)}><Pencil /></Button>
    : !request.closed && !request.questions && <Button size="xs" variant="ghost" className="rounded-full px-2.5" onClick={once(() => say(false))}>Not now</Button>

  const when = ago(request.at, now)
  const to = mail?.to ?? (request.mail && factOf(request, "To")?.match(/[^\s,;"'<>]+@[^\s,;"'<>]+/)?.[0])
  const Icon = icons[request.kind] ?? CircleHelp
  const said = request.detail && thread && request.detail.includes(thread.title)
  const asker = <BotFace agent={agent} size={18} />
  return (
    <article aria-label={request.title}>
      <Row morph={"request-" + request.id} onPress={show} title={request.title} actions={actions} wide={options && !request.closed} more={more}
        lead={to ? <PersonAvatar person={{ name: request.mail?.names?.[emailKey(to)] ?? to }} app="gmail" /> : <Mark><Icon /></Mark>}
        about={request.closed ?? request.before ?? (mail ? <span className="wrap-anywhere">{[mail.about, "to " + mail.to, mail.from && "from " + mail.from].filter(Boolean).join(" · ")} · <span className="whitespace-nowrap">{when}</span></span> : <Fits parts={[agent?.name, !said && (thread?.title ?? request.mail?.about?.label), when]} />)}
        whole={Boolean(whole ?? options)} words={whole ? whole.words : request.edited ?? (request.mail ? wordsOf(request) : request.detail)}>
        {inline && (
          <form className="relative z-[2] mt-1.5 flex gap-1.5" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => { e.stopPropagation(); if (e.key === "Escape") setWriting(false) }}
            onSubmit={(e) => { e.preventDefault(); if (typed.trim()) answer(one.id, typed.trim()) }}>
            <input autoFocus={writing} aria-label={options ? "Something else" : one.text} placeholder={options ? "Something else" : "Your answer"} value={typed} className={field}
              onChange={(e) => setFilled({ chosen: filled?.chosen ?? {}, typed: { ...filled?.typed, [one.id]: e.target.value } })} />
            <Button size="sm" type="submit" variant="primary" disabled={!typed.trim()} className="rounded-full px-3.5">Answer</Button>
          </form>
        )}
      </Row>
      <DetailCard open={open && present} onOpenChange={setOpen} container={root ?? null} layoutId={"request-" + request.id} title={request.title}
        eyebrow={<>{asker}{agent && <span className="font-medium text-foreground">{agent.name}</span>}<span className="tabular">{when}</span></>}>
        <div data-request={request.id} inert={at.late} className={cn("transition-opacity", at.late && "opacity-60")}><RequestCard key={request.id} request={request} route={route} inCard leave={() => setOpen(false)} /></div>
      </DetailCard>
    </article>
  )
}

/** The rows for `requests`, or null once the last one has gone. */
export function useRequestRows(requests: Request[], route: Route): ReactNode {
  const { loading } = useWork()
  const [gone, setGone] = useState(!requests.length)
  // What was there when he opened the page or the list is just there. A later one makes room for itself, the first one too.
  const [ready, setReady] = useState(false)
  const [first, setFirst] = useState(false)
  useEffect(() => { if (!loading) setReady(true) }, [loading])
  useEffect(() => setFirst(false), [first])
  if (gone && requests.length) {
    setGone(false)
    setFirst(ready)
  }
  // One that asks again takes the place of the one before it, so he never sees both, and a card he has open stays open with it.
  const places = useRef(new Map<string, string>()).current
  const placeOf = (r: Request) => {
    const place = places.get(r.id) ?? (r.replaces ? places.get(r.replaces) ?? r.replaces : r.id)
    places.set(r.id, place)
    return place
  }
  return gone ? null : (
    <AnimatePresence initial={first} onExitComplete={() => setGone(!requests.length)}>
      {requests.map((r) => <MovingRow key={placeOf(r)}><div data-ask><RequestRow request={r} route={route} /></div></MovingRow>)}
    </AnimatePresence>
  )
}
