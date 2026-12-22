import { useEffect, useRef } from "react"
import { PhoneIncoming, PhoneOutgoing } from "lucide-react"
import type { PhoneCall, PhoneCallDetail } from "@/bridge/types"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { usePhone, useSecond } from "@/hooks/use-phone"
import { clock } from "@/lib/clock"
import { closeDetail, morphId, openDetail, useDetail } from "@/lib/detail"
import { clock as timeOf, countdown, dayLabel } from "@/lib/format"
import { callTitle, duration, outcomeText, over, says, talked } from "@/lib/phone"
import { Confirm } from "@/views/settings"
import { DetailCard, Group } from "./detail-card"
import { InlineError } from "./inline-error"
import { CallActions, CallParty, CallPlan, FollowUps } from "./phone-cards"

/** What was said, as plain text whoever said it. */
function Transcript({ call }: { call: PhoneCallDetail }) {
  if (!call.transcript.length) return <p className="text-body text-muted-foreground">Nothing was said</p>
  const names = { remy: "Remy", you: "You", them: call.kind === "you" ? "Caller" : call.who }
  return (
    <ol className="space-y-1.5">
      {call.transcript.map((turn, i) => turn.who === "note" ? (
        <li key={i} className="px-3 py-1 text-small text-muted-foreground wrap-anywhere">{turn.text}</li>
      ) : (
        <li key={i} className="rounded-card bg-muted/55 px-3 py-2">
          <p className="flex items-baseline gap-2 text-small"><span className="min-w-0 truncate font-medium"><bdi>{names[turn.who]}</bdi></span><time className="shrink-0 text-faint tabular">{timeOf(turn.at)}</time></p>
          <p className="mt-0.5 text-body whitespace-pre-wrap text-pretty wrap-anywhere"><bdi>{turn.text}</bdi></p>
        </li>
      ))}
    </ol>
  )
}

export function CallDetail({ id, container, open }: { id: string; container: HTMLElement | null; open: boolean }) {
  const current = useDetail()
  const { line, phone, detail, busy, errors, ready } = usePhone()
  const found = phone?.calls.find((c) => c.id === id)
  const now = useSecond(open && (found?.state === "starting" || found?.state === "live"))
  const seen = useRef<{ call?: PhoneCall; detail?: PhoneCallDetail }>({})
  if (found) seen.current.call = found
  if (detail?.id === id) seen.current.detail = detail
  const call = found ?? seen.current.call
  const said = seen.current.detail
  const gone = open && !found
  useEffect(() => { if (gone) closeDetail(current) }, [gone, current])
  useEffect(() => {
    if (!open) return
    line.open(id)
    return () => line.close(id)
  }, [line, open, id])
  if (!call) return null
  const Direction = call.direction === "in" ? PhoneIncoming : PhoneOutgoing
  const seconds = talked(call)
  const status = call.state === "starting" && call.starts_at && call.starts_at > now ? `Calling in ${countdown(call.starts_at, now)}` : call.state === "live" && call.answered_at ? `On the call · ${countdown(now, call.answered_at)}` : outcomeText(call)
  const result = call.outcome === "declined" ? undefined : call.summary
  return (
    <DetailCard
      open={open && !gone}
      onOpenChange={(o) => { if (!o) openDetail(null) }}
      container={container}
      layoutId={morphId({ kind: "call", id })}
      eyebrow={<><Direction className="size-3.5 shrink-0" aria-label={call.direction === "in" ? "Incoming" : "Outgoing"} /><span className="truncate tabular">{dayLabel(call.at, clock())}, {timeOf(call.at)}{seconds ? ` · ${duration(seconds)}` : ""}</span></>}
      title={<bdi>{callTitle(call)}</bdi>}
      footer={over(call) && (
        <>
          {busy[`delete-${id}`] ? <Button size="xs" variant="pill" className="rounded-full px-2.5" disabled>Deleting…</Button> : ready
            ? <Confirm label="Delete…" title="Delete this call?" text="Its summary and transcript go too." action="Delete" onConfirm={() => line.remove(id)} />
            : <Button size="xs" variant="pill" className="rounded-full px-2.5" disabled>Delete…</Button>}
        </>
      )}
    >
      <CallParty call={call} />
      <p className="mt-3 text-lead text-pretty whitespace-pre-line wrap-anywhere tabular">{result || status}</p>
      {result && call.outcome && call.outcome !== "answered" && <p className="mt-0.5 text-small text-muted-foreground">{outcomeText(call)}</p>}
      {call.purpose && <p className="mt-1 text-body whitespace-pre-line text-muted-foreground wrap-anywhere"><bdi>{says(call)}</bdi></p>}
      <CallPlan call={call} />
      {over(call) ? <InlineError message={errors[`delete-${id}`]} onDismiss={() => line.clearError(`delete-${id}`)} /> : <CallActions call={call} now={now} />}
      <div className="mt-5 space-y-5">
        {call.follow_ups?.length ? <Group title="Follow-ups"><FollowUps call={call} /></Group> : null}
        {(over(call) || call.state === "live") && <Group title="Transcript">
          {said ? <Transcript call={said} /> : errors.detail ? <InlineError message={errors.detail} onRetry={() => line.open(id)} /> : <div className="space-y-1.5" aria-busy>{[0, 1, 2].map((i) => <Skeleton key={i} className="h-12 rounded-card" />)}</div>}
        </Group>}
      </div>
    </DetailCard>
  )
}
