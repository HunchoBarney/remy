import { useEffect, useRef, useState, type ReactNode } from "react"
import { AnimatePresence } from "@/components/in-place"
import { toast } from "sonner"
import { MovingRow } from "@/components/moving-row"
import { Button } from "@/components/ui/button"
import { ago } from "@/lib/format"
import { cn } from "@/lib/utils"
import { useWords } from "@/hooks/use-words"
import { useClient } from "@/state"
import type { Question, Request } from "@/work/model"
import { useStore, useWork } from "@/work/store"
import { agentOf, BotFace, useMinute } from "./bits"
import { RequestMail } from "./request-mail"
import { RequestRow } from "./request-row"
import { type Route } from "./route"

export type Filled = { chosen: Record<string, string[]>; typed: Record<string, string> }
const field = "h-[26px] min-w-32 flex-1 rounded-full bg-muted/60 px-3 text-body outline-none focus-visible:ring-2 focus-visible:ring-ring/50"

/** One question with choices is answered by the choice. Anything more is filled in and sent together, since the core takes every answer at once. */
function Questions({ place, questions, only, answer, after }: { place: string; questions: Question[]; only?: string; answer: (answers: Record<string, string[]>) => void; after?: ReactNode }) {
  const [{ chosen, typed } = { chosen: {}, typed: {} }, setFilled] = useWords<Filled>(place)
  const quick = questions.length === 1 && !questions[0].several && questions[0].options
  const own = (q: Question) => !q.options || q.open
  const answers = Object.fromEntries(questions.map((q) => {
    const words = typed[q.id]?.trim()
    return [q.id, q.several ? [...(chosen[q.id] ?? []), ...(words ? [words] : [])] : words ? [words] : chosen[q.id] ?? []]
  }))
  const complete = questions.every((q) => answers[q.id].length)
  const pick = (q: Question, option: string) => {
    if (quick) return answer({ [q.id]: [option] })
    const now = chosen[q.id] ?? []
    setFilled({
      chosen: { ...chosen, [q.id]: q.several ? (now.includes(option) ? now.filter((o) => o !== option) : [...now, option]) : [option] },
      typed: q.several ? typed : { ...typed, [q.id]: "" },
    })
  }
  return (
    <form className="mt-2.5 space-y-2.5" onSubmit={(e) => { e.preventDefault(); if (complete) answer(answers) }}>
      {questions.map((q) => (
        <fieldset key={q.id}>
          {q.text !== only && <legend className="mb-1.5 text-body text-pretty">{q.text}</legend>}
          <div className="flex flex-wrap items-center gap-1.5">
            {q.options?.map((o) => <Button key={o} type="button" size="sm" variant={!quick && answers[q.id].includes(o) ? "primary" : "pill"} aria-pressed={quick ? undefined : answers[q.id].includes(o)} className="h-auto min-h-[26px] max-w-full rounded-full px-3 py-1 text-left whitespace-normal" onClick={(e) => { if (!quick || e.detail < 2) pick(q, o) }}>{o}</Button>)}
            {own(q) && <input aria-label={q.options ? "Something else" : q.text} placeholder={q.options ? "Something else" : "Your answer"} value={typed[q.id] ?? ""} onChange={(e) => setFilled({ chosen, typed: { ...typed, [q.id]: e.target.value } })} className={field} />}
            {quick && !Object.values(typed).some((t) => t.trim()) && after}
          </div>
        </fieldset>
      ))}
      {(!quick || Object.values(typed).some((t) => t.trim())) && <div className="flex items-center gap-1.5"><Button size="sm" type="submit" variant="primary" disabled={!complete} className="rounded-full px-3.5">Answer</Button>{after}</div>}
    </form>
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
  // One that asks again takes the place of the one before it, so he never sees both.
  const places = useRef(new Map<string, string>()).current
  const placeOf = (r: Request) => {
    const place = places.get(r.id) ?? (r.replaces ? places.get(r.replaces) ?? r.replaces : r.id)
    places.set(r.id, place)
    return place
  }
  return gone ? null : (
    <AnimatePresence initial={first} onExitComplete={() => setGone(!requests.length)}>
      {requests.map((r) => <MovingRow key={placeOf(r)}><div data-ask><RequestRow key={r.id} request={r} route={route} /></div></MovingRow>)}
    </AnimatePresence>
  )
}

/** All of one "needs you", in the conversation that asked and in the card its row opens. */
export function RequestCard({ request, route, inThread, bare: inBlock, inCard, leave }: { request: Request; /** Inside a block that already says who asks. */ bare?: boolean; /** In a card that already says who asks and what. */ inCard?: boolean; leave?: () => void } & ({ route: Route; inThread?: boolean } | { route?: undefined; inThread: true })) {
  const work = useWork()
  const { run, edit } = useStore()
  const { words } = useClient()
  const now = useMinute()
  const bare = inBlock || inCard
  const agent = agentOf(work, request.agent)
  const thread = work.threads.find((t) => t.id === request.thread)
  const say = (yes: boolean) => void run({ type: "request.answer", request: request.id, yes, ...(yes && request.edited !== undefined && { text: request.edited }) })
  const open: ReactNode = !inThread && thread && <Button type="button" size="sm" variant="ghost" className="ml-auto rounded-full px-3 text-muted-foreground" onClick={() => { leave?.(); route.open(thread) }}>Open</Button>
  return (
    <article data-clear aria-label={request.title} className={cn(!bare && "rounded-[14px] border bg-card p-3 shadow-[0_1px_2px_rgb(0_0_0/0.04)]")}>
      {!bare && <div className="flex items-center gap-2 text-small text-muted-foreground">
        <BotFace agent={agent} size={18} />
        <span className="font-medium text-foreground">{agent?.name}</span>
        {!inThread && thread && <button className="min-w-0 truncate rounded outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50" onClick={() => route.open(thread)}>{thread.title}</button>}
        <span className="ml-auto shrink-0 tabular">{ago(request.at, now)}</span>
      </div>}
      {!inCard && <p className="mt-1.5 text-body font-medium text-pretty">{request.title}</p>}
      {request.detail && <p className={cn("mt-1 text-body text-pretty text-muted-foreground", request.kind === "send" && "rounded-lg bg-muted/60 px-2.5 py-1.5 text-foreground/85", request.kind === "command" && "font-mono text-small wrap-anywhere")}>{request.detail}</p>}
      {request.mail ? <RequestMail request={request} /> : !!request.facts?.length && <dl className="mt-1.5 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 rounded-lg bg-muted/60 px-2.5 py-2 text-body">{request.facts.map((f, i) => <div key={i} className="contents"><dt className="text-muted-foreground">{f.label}</dt><dd className={cn("max-h-48 overflow-y-auto whitespace-pre-wrap wrap-anywhere", request.kind === "command" && "font-mono text-small")}>{f.value}</dd></div>)}</dl>}
      {request.questions ? <Questions place={"answer:" + request.id} questions={request.questions} only={request.title} answer={(answers) => void run({ type: "request.answer", request: request.id, answers }).then((taken) => { if (taken) words.set("answer:" + request.id, undefined) })} after={open} /> : request.closed ? (
        <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
          {request.edited !== undefined && <Button size="sm" className="rounded-full px-3.5" onClick={() => void navigator.clipboard?.writeText(request.edited ?? "").then(() => toast("Copied"), () => toast.error("Couldn’t copy that"))}>Copy</Button>}
          <Button size="sm" variant="ghost" className="rounded-full px-3" onClick={() => edit(request)}>Dismiss</Button>
          <span className="text-small text-muted-foreground">{request.closed}</span>
          {open}
        </div>
      ) : (
        <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
          <Button size="sm" variant={request.kind === "delete" ? "destructive" : inCard ? "primary" : "default"} disabled={request.edited?.trim() === ""} className="rounded-full px-3.5" onClick={(e) => { if (e.detail < 2) say(true) }}>{request.yes}</Button>
          <Button size="sm" variant="ghost" className="rounded-full px-3" onClick={(e) => { if (e.detail < 2) say(false) }}>Not now</Button>
          {request.before && <span className="text-small text-muted-foreground">{request.before}</span>}
          {open}
        </div>
      )}
    </article>
  )
}
